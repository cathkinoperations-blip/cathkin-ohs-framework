import { GoogleGenAI } from '@google/genai';
import 'dotenv/config';
import express, { Request, Response } from 'express';
import fs from 'fs';
import nodemailer from 'nodemailer';
import path from 'path';
import pg from 'pg';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';

const { Pool } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let pool: pg.Pool | null = null;

function getPool(): pg.Pool | null {
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) {
    return null;
  }
  if (!pool) {
    pool = new Pool({
      connectionString,
      ssl: { rejectUnauthorized: false },
    });
  }
  return pool;
}

function normalizeApiKey(raw: string | undefined): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .trim();
  if (!cleaned || cleaned === 'MY_GEMINI_API_KEY' || cleaned === 'your_api_key_here') {
    return '';
  }
  return cleaned;
}

function getAiClient(): GoogleGenAI | null {
  const apiKey =
    normalizeApiKey(process.env.GEMINI_API_KEY) ||
    normalizeApiKey(process.env.GOOGLE_API_KEY);
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

function formatGeminiError(err: unknown, fallback = 'AI analysis error'): { status: number; message: string } {
  const errObj = err as { message?: string; body?: string; statusCode?: number };
  const rawError = errObj?.body || errObj?.message || fallback;
  let friendlyMessage = rawError;
  try {
    const parsed = JSON.parse(rawError);
    const firstErr = Array.isArray(parsed) ? parsed[0]?.error : parsed?.error;
    if (firstErr?.message) {
      friendlyMessage = firstErr.message;
    }
  } catch {
    // Keep rawError when not JSON
  }

  if (/API_KEY_INVALID|API key not valid|PERMISSION_DENIED/i.test(rawError)) {
    return {
      status: 400,
      message: 'Gemini API key is invalid or missing. Please check GEMINI_API_KEY in Settings > Secrets.',
    };
  }

  return {
    status: errObj?.statusCode && errObj.statusCode >= 400 ? errObj.statusCode : 500,
    message: friendlyMessage,
  };
}

function getMailer() {
  if (!process.env.GMAIL_USER || !process.env.GMAIL_APP_PASSWORD) {
    return null;
  }
  return nodemailer.createTransport({
    service: 'gmail',
    auth: {
      user: process.env.GMAIL_USER,
      pass: process.env.GMAIL_APP_PASSWORD,
    },
  });
}

async function getEmailsByRoles(dbPool: pg.Pool, roles: string[] = []): Promise<string[]> {
  if (!roles || roles.length === 0) return [];
  try {
    const query = `
      SELECT DISTINCT email
      FROM estate_users
      WHERE role = ANY($1::text[])
        AND is_active = true
        AND email IS NOT NULL;
    `;
    const res = await dbPool.query<{ email: string }>(query, [roles]);
    return res.rows.map((r) => r.email).filter(Boolean);
  } catch (err) {
    console.error('Error fetching role emails from estate_users:', err);
    return [];
  }
}

async function sendNotification({
  to,
  subject,
  title,
  bodyHtml,
}: {
  to: string | string[];
  subject: string;
  title: string;
  bodyHtml: string;
}): Promise<{ ok: boolean; skipped?: boolean; error?: string }> {
  const transporter = getMailer();
  if (!transporter) {
    return { ok: false, skipped: true, error: 'GMAIL_USER or GMAIL_APP_PASSWORD is not configured.' };
  }

  const recipientList = Array.isArray(to) ? [...new Set(to.filter(Boolean))] : [to].filter(Boolean);
  if (recipientList.length === 0) {
    return { ok: false, skipped: true, error: 'No email recipients.' };
  }

  const emailContent = `
    <div style="font-family: Arial, sans-serif; color: #2d3748; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 8px; overflow: hidden;">
      <div style="background: #1a202c; color: #ffffff; padding: 16px 20px; text-align: center;">
        <h2 style="margin: 0; font-size: 18px;">Cathkin Estates HOA — OHS Register</h2>
      </div>
      <div style="padding: 24px; background: #ffffff;">
        <h3 style="color: #2b6cb0; margin-top: 0;">${title}</h3>
        ${bodyHtml}
      </div>
      <div style="background: #edf2f7; padding: 12px 20px; font-size: 12px; color: #718096; text-align: center;">
        Cathkin Estates Health, Safety & Environmental Governance System
      </div>
    </div>
  `;

  try {
    await transporter.sendMail({
      from: `"Cathkin Operations" <${process.env.GMAIL_USER}>`,
      to: recipientList.join(','),
      subject: `[Cathkin OHS] ${subject}`,
      html: emailContent,
    });
    return { ok: true };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Failed to send email notification';
    console.error('Failed to send email notification:', err);
    return { ok: false, error: message };
  }
}

function escapeHtmlServer(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeTelegramChatId(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('@')) return trimmed;
  return trimmed.replace(/[^\d-]/g, '');
}

async function sendTelegramMessage({
  chatId,
  textBody,
}: {
  chatId: string;
  textBody: string;
}): Promise<{ ok: boolean; skipped?: boolean; messageId?: number; error?: string }> {
  const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim();
  if (!botToken) {
    return {
      ok: false,
      skipped: true,
      error: 'TELEGRAM_BOT_TOKEN is not configured.',
    };
  }

  const normalizedChatId = normalizeTelegramChatId(chatId);
  if (!normalizedChatId) {
    return { ok: false, error: `Invalid Telegram Chat ID: ${chatId}` };
  }

  const endpoint = `https://api.telegram.org/bot${botToken}/sendMessage`;
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: normalizedChatId,
        text: textBody.slice(0, 4096),
        disable_web_page_preview: true,
      }),
    });
    const data = (await response.json()) as {
      ok?: boolean;
      result?: { message_id?: number };
      description?: string;
      error_code?: number;
    };
    if (!response.ok || !data?.ok) {
      const rawDesc = data?.description || `Telegram Bot API error (${response.status})`;
      const friendlyError = /chat not found/i.test(rawDesc)
        ? `Chat not found for ID "${normalizedChatId}". Telegram requires a numeric Chat ID (not a phone number), and the recipient must first press Start on the bot. Use Detect Chats on the Notification Contacts page.`
        : rawDesc;
      return {
        ok: false,
        error: friendlyError,
      };
    }
    return { ok: true, messageId: data?.result?.message_id };
  } catch (err: unknown) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Telegram network error',
    };
  }
}

let notificationSchemaEnsured = false;
async function ensureNotificationSchema(dbPool: pg.Pool) {
  if (notificationSchemaEnsured) return;
  await dbPool.query(`
    CREATE TABLE IF NOT EXISTS notification_contacts (
      id SERIAL PRIMARY KEY,
      full_name TEXT NOT NULL,
      role_title TEXT,
      email TEXT,
      mobile_number TEXT,
      telegram_chat_id TEXT,
      notify_email BOOLEAN NOT NULL DEFAULT TRUE,
      notify_telegram BOOLEAN NOT NULL DEFAULT TRUE,
      notify_whatsapp BOOLEAN NOT NULL DEFAULT FALSE,
      alert_on_defect BOOLEAN NOT NULL DEFAULT TRUE,
      alert_on_weekly BOOLEAN NOT NULL DEFAULT TRUE,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    ALTER TABLE notification_contacts ADD COLUMN IF NOT EXISTS telegram_chat_id TEXT;
    ALTER TABLE notification_contacts ADD COLUMN IF NOT EXISTS notify_telegram BOOLEAN NOT NULL DEFAULT TRUE;
    CREATE TABLE IF NOT EXISTS notification_logs (
      id SERIAL PRIMARY KEY,
      event_type TEXT NOT NULL,
      channel TEXT NOT NULL,
      recipient_summary TEXT,
      status TEXT NOT NULL,
      details TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  notificationSchemaEnsured = true;
}

let inspectionLogsSchemaEnsured = false;
async function ensureInspectionLogsSchema(dbPool: pg.Pool) {
  if (inspectionLogsSchemaEnsured) return;
  await dbPool.query(`
    ALTER TABLE inspection_logs ADD COLUMN IF NOT EXISTS checklist_type TEXT;
    ALTER TABLE inspection_logs ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();
  `);
  inspectionLogsSchemaEnsured = true;
}

interface NotificationContactRow {
  id: number;
  full_name: string;
  role_title: string | null;
  email: string | null;
  mobile_number: string | null;
  telegram_chat_id: string | null;
  notify_email: boolean;
  notify_telegram: boolean;
  alert_on_defect: boolean;
  alert_on_weekly: boolean;
  is_active: boolean;
}

async function logNotificationAttempt(
  dbPool: pg.Pool,
  entry: {
    eventType: string;
    channel: 'email' | 'telegram';
    recipientSummary: string;
    status: 'sent' | 'partial' | 'skipped' | 'failed';
    details: string;
  },
) {
  try {
    await dbPool.query(
      `INSERT INTO notification_logs (event_type, channel, recipient_summary, status, details)
       VALUES ($1, $2, $3, $4, $5);`,
      [entry.eventType, entry.channel, entry.recipientSummary, entry.status, entry.details],
    );
  } catch (err) {
    console.error('Failed to record notification_logs entry:', err);
  }
}

async function dispatchChecklistNotifications(
  dbPool: pg.Pool,
  params: {
    eventType: 'defect_logged' | 'weekly_report' | 'test_notification';
    subject: string;
    emailTitle: string;
    emailHtml: string;
    telegramText: string;
    contactId?: number | null;
  },
) {
  await ensureNotificationSchema(dbPool);

  let contactsRes: pg.QueryResult<NotificationContactRow>;
  if (params.contactId) {
    contactsRes = await dbPool.query<NotificationContactRow>(
      'SELECT * FROM notification_contacts WHERE id = $1 LIMIT 1;',
      [params.contactId],
    );
  } else if (params.eventType === 'defect_logged') {
    contactsRes = await dbPool.query<NotificationContactRow>(
      'SELECT * FROM notification_contacts WHERE is_active = TRUE AND alert_on_defect = TRUE;',
    );
  } else if (params.eventType === 'weekly_report') {
    contactsRes = await dbPool.query<NotificationContactRow>(
      'SELECT * FROM notification_contacts WHERE is_active = TRUE AND alert_on_weekly = TRUE;',
    );
  } else {
    contactsRes = await dbPool.query<NotificationContactRow>(
      'SELECT * FROM notification_contacts WHERE is_active = TRUE;',
    );
  }

  const contacts = contactsRes.rows;
  const emailRecipients = [
    ...new Set(
      contacts
        .filter((c) => c.notify_email && c.email && c.email.trim() !== '')
        .map((c) => c.email!.trim()),
    ),
  ];

  const telegramTargetsMap = new Map<string, string>();
  contacts.forEach((c) => {
    if (c.notify_telegram && c.telegram_chat_id && c.telegram_chat_id.trim() !== '') {
      const normalized = normalizeTelegramChatId(c.telegram_chat_id);
      if (normalized && !telegramTargetsMap.has(normalized)) {
        telegramTargetsMap.set(normalized, `${c.full_name} (${normalized})`);
      }
    }
  });
  const defaultChatId = process.env.TELEGRAM_DEFAULT_CHAT_ID?.trim();
  if (defaultChatId && !params.contactId && telegramTargetsMap.size === 0) {
    const normalizedDefault = normalizeTelegramChatId(defaultChatId);
    if (normalizedDefault) {
      telegramTargetsMap.set(normalizedDefault, `Default Telegram Chat (${normalizedDefault})`);
    }
  }
  const telegramTargets = Array.from(telegramTargetsMap.entries()).map(([chatId, label]) => ({
    chatId,
    label,
  }));

  // Email dispatch
  let emailSummary: { status: 'sent' | 'skipped' | 'failed'; count: number; error?: string };
  if (emailRecipients.length === 0) {
    emailSummary = { status: 'skipped', count: 0, error: 'No active contacts subscribed to email alerts.' };
    await logNotificationAttempt(dbPool, {
      eventType: params.eventType,
      channel: 'email',
      recipientSummary: '0 recipients',
      status: 'skipped',
      details: emailSummary.error || 'No email recipients',
    });
  } else {
    const emailRes = await sendNotification({
      to: emailRecipients,
      subject: params.subject,
      title: params.emailTitle,
      bodyHtml: params.emailHtml,
    });
    if (emailRes.ok) {
      emailSummary = { status: 'sent', count: emailRecipients.length };
      await logNotificationAttempt(dbPool, {
        eventType: params.eventType,
        channel: 'email',
        recipientSummary: emailRecipients.join(', '),
        status: 'sent',
        details: `Delivered to ${emailRecipients.length} email recipient(s).`,
      });
    } else if (emailRes.skipped) {
      emailSummary = { status: 'skipped', count: 0, error: emailRes.error };
      await logNotificationAttempt(dbPool, {
        eventType: params.eventType,
        channel: 'email',
        recipientSummary: emailRecipients.join(', '),
        status: 'skipped',
        details: emailRes.error || 'Email transport not configured.',
      });
    } else {
      emailSummary = { status: 'failed', count: 0, error: emailRes.error };
      await logNotificationAttempt(dbPool, {
        eventType: params.eventType,
        channel: 'email',
        recipientSummary: emailRecipients.join(', '),
        status: 'failed',
        details: emailRes.error || 'Email delivery failed.',
      });
    }
  }

  // Telegram dispatch via Bot API
  let telegramSummary: {
    status: 'sent' | 'partial' | 'skipped' | 'failed';
    sentCount: number;
    failedCount: number;
    errors: string[];
  };
  if (telegramTargets.length === 0) {
    telegramSummary = {
      status: 'skipped',
      sentCount: 0,
      failedCount: 0,
      errors: ['No active contacts with a Telegram Chat ID subscribed.'],
    };
    await logNotificationAttempt(dbPool, {
      eventType: params.eventType,
      channel: 'telegram',
      recipientSummary: '0 recipients',
      status: 'skipped',
      details: 'No active contacts with a Telegram Chat ID subscribed.',
    });
  } else {
    let sentCount = 0;
    let skippedConfig = false;
    const errors: string[] = [];
    const recipientLabels: string[] = [];

    for (const target of telegramTargets) {
      recipientLabels.push(target.label);
      const tgRes = await sendTelegramMessage({
        chatId: target.chatId,
        textBody: params.telegramText,
      });
      if (tgRes.ok) {
        sentCount += 1;
      } else {
        if (tgRes.skipped) skippedConfig = true;
        if (tgRes.error) errors.push(`${target.label}: ${tgRes.error}`);
      }
    }

    const failedCount = telegramTargets.length - sentCount;
    const status: 'sent' | 'partial' | 'skipped' | 'failed' =
      sentCount === telegramTargets.length
        ? 'sent'
        : sentCount > 0
          ? 'partial'
          : skippedConfig
            ? 'skipped'
            : 'failed';

    telegramSummary = { status, sentCount, failedCount, errors };
    await logNotificationAttempt(dbPool, {
      eventType: params.eventType,
      channel: 'telegram',
      recipientSummary: recipientLabels.join(', '),
      status,
      details:
        sentCount > 0
          ? `Sent to ${sentCount}/${telegramTargets.length} Telegram recipient(s).${errors.length ? ' Errors: ' + errors.join('; ') : ''}`
          : errors.join('; ') || 'Telegram delivery skipped.',
    });
  }

  return { email: emailSummary, telegram: telegramSummary };
}

async function notifyDefectLogged(
  dbPool: pg.Pool,
  defect: {
    equipment_name: string;
    operator_name: string;
    defect_description: string;
    severity: string;
    corrective_action?: string | null;
    target_date?: string | null;
    ai_analysis?: unknown;
  },
) {
  let aiRisk = '';
  let aiRecommended = '';
  if (defect.ai_analysis) {
    try {
      const parsed =
        typeof defect.ai_analysis === 'string' ? JSON.parse(defect.ai_analysis) : defect.ai_analysis;
      if (parsed && typeof parsed === 'object') {
        const aiObj = parsed as { safety_risk?: string; recommended_action?: string };
        aiRisk = aiObj.safety_risk || '';
        aiRecommended = aiObj.recommended_action || '';
      }
    } catch {
      // ignore non-JSON ai_analysis
    }
  }

  const emailHtml = `
    <p>A new equipment or operational checklist defect has been logged in the OHS Register:</p>
    <ul style="line-height: 1.7;">
      <li><strong>Equipment / Suite:</strong> ${escapeHtmlServer(defect.equipment_name)}</li>
      <li><strong>Operator:</strong> ${escapeHtmlServer(defect.operator_name)}</li>
      <li><strong>Severity:</strong> ${escapeHtmlServer(defect.severity)}</li>
      <li><strong>Defect Description:</strong> ${escapeHtmlServer(defect.defect_description)}</li>
      ${defect.corrective_action ? `<li><strong>Corrective Action:</strong> ${escapeHtmlServer(defect.corrective_action)}</li>` : ''}
      ${defect.target_date ? `<li><strong>Target Date:</strong> ${escapeHtmlServer(defect.target_date)}</li>` : ''}
      ${aiRisk ? `<li><strong>AI Safety Risk Note:</strong> ${escapeHtmlServer(aiRisk)}</li>` : ''}
      ${aiRecommended && !defect.corrective_action ? `<li><strong>AI Recommended Action:</strong> ${escapeHtmlServer(aiRecommended)}</li>` : ''}
    </ul>
  `;

  const telegramLines = [
    `⚠️ Cathkin OHS Defect Logged`,
    `Equipment: ${defect.equipment_name}`,
    `Severity: ${defect.severity}`,
    `Operator: ${defect.operator_name}`,
    `Issue: ${defect.defect_description}`,
    defect.corrective_action ? `Action: ${defect.corrective_action}` : aiRecommended ? `Suggested Action: ${aiRecommended}` : '',
    defect.target_date ? `Target Date: ${defect.target_date}` : '',
  ].filter(Boolean);

  return dispatchChecklistNotifications(dbPool, {
    eventType: 'defect_logged',
    subject: `Defect Logged: ${defect.equipment_name} (${defect.severity})`,
    emailTitle: 'Equipment Defect Alert',
    emailHtml,
    telegramText: telegramLines.join('\n'),
  });
}

async function buildWeeklyChecklistSummary(dbPool: pg.Pool) {
  await ensureInspectionLogsSchema(dbPool);
  await ensureEquipmentDefectsSchemaHelper(dbPool);

  const categoriesRes = await dbPool.query<{
    id: number;
    category_slug: string;
    title: string;
    status: string | null;
  }>(
    `SELECT id, category_slug, title, status
     FROM checklist_categories
     WHERE LOWER(COALESCE(status, 'Active')) = 'active'
     ORDER BY display_order ASC, id ASC;`,
  );

  const logsRes = await dbPool.query<{
    id: number;
    log_date: string | null;
    checklist_type: string | null;
    results_data: Array<{ itemId?: string | number }> | string | null;
    created_at: string | null;
  }>(
    `SELECT id, TO_CHAR(NULLIF(log_date::text, '')::date, 'YYYY-MM-DD') AS log_date, checklist_type, results_data, created_at
     FROM inspection_logs
     WHERE created_at >= NOW() - INTERVAL '7 days'
        OR NULLIF(log_date::text, '')::date >= (CURRENT_DATE - INTERVAL '7 days')::date
     ORDER BY id DESC;`,
  );

  const itemCategoriesRes = await dbPool.query<{ id: number; category: string }>(
    `SELECT id, LOWER(category) AS category FROM checklist_items;`,
  );
  const itemIdToCategory = new Map<string, string>();
  itemCategoriesRes.rows.forEach((row) => {
    itemIdToCategory.set(String(row.id), row.category);
  });

  const defectsCountRes = await dbPool.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
     FROM equipment_defects
     WHERE created_at >= NOW() - INTERVAL '7 days';`,
  );

  const activeSuites = categoriesRes.rows;
  const countsBySlug = new Map<string, number>();
  const lastDateBySlug = new Map<string, string>();
  let unmappedLogsCount = 0;

  activeSuites.forEach((s) => {
    countsBySlug.set((s.category_slug || '').toLowerCase(), 0);
  });

  for (const log of logsRes.rows) {
    let slug = (log.checklist_type || '').trim().toLowerCase();
    if (!slug) {
      let parsedResults = log.results_data;
      if (typeof parsedResults === 'string') {
        try {
          parsedResults = JSON.parse(parsedResults);
        } catch {
          parsedResults = [];
        }
      }
      if (Array.isArray(parsedResults)) {
        for (const r of parsedResults) {
          const matchedCat = r?.itemId !== undefined ? itemIdToCategory.get(String(r.itemId)) : undefined;
          if (matchedCat) {
            slug = matchedCat === 'slasher' ? 'tractor' : matchedCat;
            break;
          }
        }
      }
    }

    if (slug && countsBySlug.has(slug)) {
      countsBySlug.set(slug, (countsBySlug.get(slug) || 0) + 1);
      if (log.log_date && !lastDateBySlug.has(slug)) {
        lastDateBySlug.set(slug, log.log_date);
      }
    } else {
      unmappedLogsCount += 1;
    }
  }

  const suiteBreakdown = activeSuites.map((suite) => {
    const slug = (suite.category_slug || '').toLowerCase();
    const loggedCount = countsBySlug.get(slug) || 0;
    return {
      id: suite.id,
      title: suite.title,
      category_slug: suite.category_slug,
      loggedCount,
      lastLoggedDate: lastDateBySlug.get(slug) || null,
      isMissing: loggedCount === 0,
    };
  });

  const missingSuites = suiteBreakdown.filter((s) => s.isMissing);
  const now = new Date();
  const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

  return {
    periodStart: sevenDaysAgo.toISOString().split('T')[0],
    periodEnd: now.toISOString().split('T')[0],
    totalLogged: logsRes.rows.length,
    totalActiveSuites: activeSuites.length,
    coveredSuitesCount: suiteBreakdown.filter((s) => !s.isMissing).length,
    missingSuitesCount: missingSuites.length,
    totalDefectsLogged: Number(defectsCountRes.rows[0]?.count || 0),
    unmappedLogsCount,
    suiteBreakdown,
    missingSuites,
  };
}

let equipmentDefectsSchemaEnsured = false;
async function ensureEquipmentDefectsSchemaHelper(dbPool: pg.Pool) {
  if (equipmentDefectsSchemaEnsured) return;
  await dbPool.query(`
    ALTER TABLE equipment_defects ADD COLUMN IF NOT EXISTS image_url TEXT;
    ALTER TABLE equipment_defects ADD COLUMN IF NOT EXISTS ai_analysis TEXT;
    ALTER TABLE equipment_defects ADD COLUMN IF NOT EXISTS corrective_action TEXT;
    ALTER TABLE equipment_defects ADD COLUMN IF NOT EXISTS target_date TEXT;
    ALTER TABLE equipment_defects ADD COLUMN IF NOT EXISTS corrective_action_attachment TEXT;
    ALTER TABLE equipment_defects ADD COLUMN IF NOT EXISTS corrective_action_attachment_name TEXT;
  `);
  equipmentDefectsSchemaEnsured = true;
}

function dbUnavailable(res: Response) {
  return res.status(503).json({
    success: false,
    error: 'Database is not configured. Please set DATABASE_URL in your environment variables.',
  });
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  if (!process.env.DATABASE_URL) {
    console.warn('[DB] DATABASE_URL is not configured. Read endpoints will return empty lists until DATABASE_URL is set.');
  }

  app.use(express.json({ limit: '50mb' }));

  // =========================================================================
  // Health Check
  // =========================================================================
  app.get('/api/health', async (_req: Request, res: Response) => {
    const db = getPool();
    if (!db) {
      return res.status(200).json({ status: 'ok', database: 'unconfigured' });
    }
    try {
      await db.query('SELECT 1');
      return res.json({ status: 'ok', database: 'connected' });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Database connection error';
      return res.status(500).json({ status: 'error', database: 'disconnected', error: message });
    }
  });

  // =========================================================================
  // Checklist Categories
  // =========================================================================
  app.get('/api/checklist-categories', async (_req: Request, res: Response) => {
    const db = getPool();
    if (!db) return res.status(200).json([]);
    try {
      const result = await db.query('SELECT * FROM checklist_categories ORDER BY display_order ASC, id ASC');
      return res.status(200).json(result.rows);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Database error';
      return res.status(500).json({ error: message });
    }
  });

  app.post('/api/checklist-categories', async (req: Request, res: Response) => {
    const db = getPool();
    if (!db) return dbUnavailable(res);
    try {
      const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
      if (!title) {
        return res.status(400).json({ success: false, error: 'Suite title is required.' });
      }
      const rawSlug = typeof req.body?.category_slug === 'string' ? req.body.category_slug.trim() : '';
      const categorySlug =
        rawSlug ||
        title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '');
      if (!categorySlug) {
        return res.status(400).json({ success: false, error: 'Valid category slug is required.' });
      }
      const description = typeof req.body?.description === 'string' ? req.body.description.trim() : '';
      const status = typeof req.body?.status === 'string' && req.body.status.trim() ? req.body.status.trim() : 'Active';
      const borderColor =
        typeof req.body?.border_color === 'string' && req.body.border_color.trim()
          ? req.body.border_color.trim()
          : '#3182ce';
      const parsedOrder =
        req.body?.display_order !== undefined && req.body?.display_order !== '' && !Number.isNaN(Number(req.body.display_order))
          ? Number(req.body.display_order)
          : null;

      await db.query(
        `SELECT setval(pg_get_serial_sequence('checklist_categories', 'id'), COALESCE((SELECT MAX(id) FROM checklist_categories), 0) + 1, false);`,
      );

      const result = await db.query(
        `INSERT INTO checklist_categories (title, category_slug, description, status, border_color, display_order)
         VALUES ($1, $2, $3, $4, $5, COALESCE($6, (SELECT COALESCE(MAX(display_order), 0) + 1 FROM checklist_categories)))
         RETURNING *;`,
        [title, categorySlug, description, status, borderColor, parsedOrder],
      );
      return res.status(201).json({ success: true, category: result.rows[0] });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Database error';
      return res.status(500).json({ success: false, error: message });
    }
  });

  const handleDeleteChecklistCategory = async (req: Request, res: Response) => {
    const db = getPool();
    if (!db) return dbUnavailable(res);
    try {
      const idParam = req.params.id ?? (typeof req.query.id === 'string' ? req.query.id : undefined) ?? req.body?.id;
      const slugParam =
        (typeof req.query.slug === 'string' ? req.query.slug : undefined) ?? req.body?.category_slug;

      if (idParam !== undefined && idParam !== null && String(idParam).trim() !== '') {
        const result = await db.query('DELETE FROM checklist_categories WHERE id = $1 RETURNING *;', [idParam]);
        if (result.rowCount === 0) {
          return res.status(404).json({ success: false, error: 'Inspection suite not found.' });
        }
        return res.status(200).json({ success: true, deleted: result.rows[0] });
      }

      if (typeof slugParam === 'string' && slugParam.trim() !== '') {
        const result = await db.query('DELETE FROM checklist_categories WHERE category_slug = $1 RETURNING *;', [
          slugParam.trim(),
        ]);
        if (result.rowCount === 0) {
          return res.status(404).json({ success: false, error: 'Inspection suite not found.' });
        }
        return res.status(200).json({ success: true, deleted: result.rows[0] });
      }

      return res.status(400).json({ success: false, error: 'Suite ID or category_slug is required.' });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Database error';
      return res.status(500).json({ success: false, error: message });
    }
  };

  app.delete('/api/checklist-categories', handleDeleteChecklistCategory);
  app.delete('/api/checklist-categories/:id', handleDeleteChecklistCategory);

  // =========================================================================
  // Checklist Items
  // =========================================================================
  let checklistItemsSchemaEnsured = false;
  async function ensureChecklistItemsSchema(dbPool: pg.Pool) {
    if (checklistItemsSchemaEnsured) return;
    await dbPool.query(
      'ALTER TABLE checklist_items ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;',
    );
    checklistItemsSchemaEnsured = true;
  }

  app.get('/api/checklist-items', async (req: Request, res: Response) => {
    const db = getPool();
    if (!db) return res.status(200).json([]);
    try {
      await ensureChecklistItemsSchema(db);
      const includeInactive = req.query.include_inactive === 'true';
      const activeClause = includeInactive ? '' : ' AND (is_active IS TRUE OR is_active IS NULL)';
      const category = typeof req.query.category === 'string' ? req.query.category : '';
      if (category) {
        const categories = category
          .split(',')
          .map((c) => c.trim().toLowerCase())
          .filter(Boolean);
        const result = await db.query(
          `SELECT * FROM checklist_items WHERE LOWER(category) = ANY($1::text[])${activeClause} ORDER BY COALESCE(display_order, id) ASC, id ASC`,
          [categories],
        );
        return res.status(200).json(result.rows);
      }
      const whereClause = includeInactive ? '' : 'WHERE (is_active IS TRUE OR is_active IS NULL)';
      const result = await db.query(
        `SELECT * FROM checklist_items ${whereClause} ORDER BY COALESCE(display_order, id) ASC, id ASC`,
      );
      return res.status(200).json(result.rows);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Database error';
      return res.status(500).json({ error: message });
    }
  });

  app.post('/api/checklist-items', async (req: Request, res: Response) => {
    const db = getPool();
    if (!db) return dbUnavailable(res);
    try {
      await ensureChecklistItemsSchema(db);
      const normalizedCategory = typeof req.body?.category === 'string' ? req.body.category.trim().toLowerCase() : '';
      const component = typeof req.body?.component === 'string' ? req.body.component.trim() : '';
      const description = typeof req.body?.description === 'string' ? req.body.description.trim() : '';
      const frequency = typeof req.body?.frequency === 'string' && req.body.frequency.trim() ? req.body.frequency.trim() : 'Daily';
      const riskLevel = typeof req.body?.risk_level === 'string' && req.body.risk_level.trim() ? req.body.risk_level.trim() : 'Med';

      if (!normalizedCategory || !component || !description) {
        return res.status(400).json({ success: false, error: 'Category, component, and description are required.' });
      }

      const catLookup = await db.query(
        'SELECT id FROM checklist_categories WHERE LOWER(category_slug) = $1 LIMIT 1;',
        [normalizedCategory],
      );
      const categoryId = catLookup.rows[0]?.id ?? null;

      await db.query(
        `SELECT setval(pg_get_serial_sequence('checklist_items', 'id'), COALESCE((SELECT MAX(id) FROM checklist_items), 0) + 1, false);`,
      );

      const result = await db.query(
        `INSERT INTO checklist_items (category, component, description, frequency, risk_level, category_id, display_order, is_active)
         VALUES (
           $1::text, $2, $3, $4, $5, $6,
           (SELECT COALESCE(MAX(display_order), 0) + 1 FROM checklist_items WHERE LOWER(category) = $1::text),
           TRUE
         )
         RETURNING *;`,
        [normalizedCategory, component, description, frequency, riskLevel, categoryId],
      );
      return res.status(201).json(result.rows[0]);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Database error';
      return res.status(500).json({ success: false, error: message });
    }
  });

  const handleUpdateChecklistItem = async (req: Request, res: Response) => {
    const db = getPool();
    if (!db) return dbUnavailable(res);
    try {
      await ensureChecklistItemsSchema(db);
      const idParam = req.params.id ?? req.body?.id;
      const component = typeof req.body?.component === 'string' ? req.body.component.trim() : '';
      const description = typeof req.body?.description === 'string' ? req.body.description.trim() : '';
      const frequency = typeof req.body?.frequency === 'string' && req.body.frequency.trim() ? req.body.frequency.trim() : 'Daily';
      const riskLevel = typeof req.body?.risk_level === 'string' && req.body.risk_level.trim() ? req.body.risk_level.trim() : 'Med';

      if (idParam === undefined || idParam === null || String(idParam).trim() === '') {
        return res.status(400).json({ success: false, error: 'Checklist item ID is required.' });
      }
      if (!component || !description) {
        return res.status(400).json({ success: false, error: 'Component and description are required.' });
      }

      const result = await db.query(
        `UPDATE checklist_items
         SET component = $1, description = $2, frequency = $3, risk_level = $4
         WHERE id = $5
         RETURNING *;`,
        [component, description, frequency, riskLevel, idParam],
      );
      if (result.rowCount === 0) {
        return res.status(404).json({ success: false, error: 'Checklist item not found.' });
      }
      return res.status(200).json({ success: true, item: result.rows[0] });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Database error';
      return res.status(500).json({ success: false, error: message });
    }
  };

  app.put('/api/checklist-items', handleUpdateChecklistItem);
  app.patch('/api/checklist-items/:id', handleUpdateChecklistItem);

  const handleDeleteChecklistItem = async (req: Request, res: Response) => {
    const db = getPool();
    if (!db) return dbUnavailable(res);
    try {
      await ensureChecklistItemsSchema(db);
      const idParam = req.params.id ?? (typeof req.query.id === 'string' ? req.query.id : undefined) ?? req.body?.id;
      if (idParam === undefined || idParam === null || String(idParam).trim() === '') {
        return res.status(400).json({ success: false, error: 'Checklist item ID is required.' });
      }
      // Soft-hide item so historical inspection_logs referencing itemId remain intact
      const result = await db.query(
        'UPDATE checklist_items SET is_active = FALSE WHERE id = $1 RETURNING *;',
        [idParam],
      );
      if (result.rowCount === 0) {
        return res.status(404).json({ success: false, error: 'Checklist item not found.' });
      }
      return res.status(200).json({ success: true, hidden: result.rows[0], deleted: result.rows[0] });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Database error';
      return res.status(500).json({ success: false, error: message });
    }
  };

  app.delete('/api/checklist-items', handleDeleteChecklistItem);
  app.delete('/api/checklist-items/:id', handleDeleteChecklistItem);

  // =========================================================================
  // Defects (and aliases /api/resolve-defect, /api/save-defect, /api/analyze-defect)
  // =========================================================================
  app.all('/api/defects', async (req: Request, res: Response) => {
    const action = (typeof req.query.action === 'string' ? req.query.action : undefined) || req.body?.action;
    const db = getPool();

    if (!db) {
      if (req.method === 'GET') {
        return res.status(200).json({ success: true, defects: [] });
      }
      return dbUnavailable(res);
    }

    try {
      await ensureEquipmentDefectsSchemaHelper(db);

      if (req.method === 'GET' && action === 'list') {
        const result = await db.query(
          `SELECT * FROM equipment_defects WHERE status != 'Verified & Closed' AND status != 'Closed' ORDER BY created_at DESC;`,
        );
        return res.status(200).json({ success: true, defects: result.rows });
      }

      if (req.method === 'GET' && action === 'history') {
        const result = await db.query(
          `SELECT * FROM equipment_defects WHERE status = 'Closed' OR status = 'Verified & Closed' ORDER BY verified_at DESC;`,
        );
        return res.status(200).json({ success: true, defects: result.rows });
      }

      if (req.method === 'POST' && action === 'create') {
        const {
          equipment_name,
          operator_name,
          defect_description,
          severity,
          verified_by,
          image_url,
          ai_analysis,
          corrective_action,
          target_date,
          corrective_action_attachment,
          corrective_action_attachment_name,
        } = req.body;
        if (!equipment_name || !defect_description) {
          return res.status(400).json({ success: false, error: 'Equipment name and defect description are required.' });
        }
        const serializedAi =
          ai_analysis === undefined || ai_analysis === null
            ? null
            : typeof ai_analysis === 'string'
              ? ai_analysis
              : JSON.stringify(ai_analysis);
        const result = await db.query(
          `INSERT INTO equipment_defects (equipment_name, operator_name, defect_description, severity, status, verified_by, image_url, ai_analysis, corrective_action, target_date, corrective_action_attachment, corrective_action_attachment_name, created_at)
           VALUES ($1, $2, $3, $4, 'Open', $5, $6, $7, $8, $9, $10, $11, NOW())
           RETURNING id;`,
          [
            equipment_name,
            operator_name || 'Unknown Operator',
            defect_description,
            severity || 'Moderate',
            verified_by || null,
            image_url || null,
            serializedAi,
            corrective_action || null,
            target_date || null,
            corrective_action_attachment || null,
            corrective_action_attachment_name || null,
          ],
        );

        try {
          await notifyDefectLogged(db, {
            equipment_name,
            operator_name: operator_name || 'Unknown Operator',
            defect_description,
            severity: severity || 'Moderate',
            corrective_action: corrective_action || null,
            target_date: target_date || null,
            ai_analysis,
          });
        } catch (notifyErr) {
          console.error('Non-blocking defect alert dispatch error:', notifyErr);
        }

        return res.status(200).json({
          success: true,
          message: 'Defect logged successfully with lifecycle tracking.',
          defectId: result.rows[0].id,
        });
      }

      if (req.method === 'POST' && action === 'update-action') {
        const {
          id,
          corrective_action,
          corrective_action_attachment,
          corrective_action_attachment_name,
        } = req.body;
        if (!id) {
          return res.status(400).json({ success: false, error: 'Defect ID is required' });
        }
        const result = await db.query(
          `UPDATE equipment_defects
           SET corrective_action = COALESCE($2, corrective_action),
               corrective_action_attachment = $3,
               corrective_action_attachment_name = $4
           WHERE id = $1
           RETURNING *;`,
          [
            id,
            corrective_action !== undefined ? corrective_action : null,
            corrective_action_attachment || null,
            corrective_action_attachment_name || null,
          ],
        );
        if (result.rowCount === 0) {
          return res.status(404).json({ success: false, error: 'Defect not found' });
        }
        return res.status(200).json({ success: true, defect: result.rows[0] });
      }

      if (req.method === 'POST' && action === 'close') {
        const {
          id,
          corrective_action,
          corrective_action_attachment,
          corrective_action_attachment_name,
        } = req.body;
        if (!id) {
          return res.status(400).json({ success: false, error: 'Defect ID is required' });
        }
        const result = await db.query(
          `UPDATE equipment_defects
           SET status = 'Closed',
               verified_at = NOW(),
               corrective_action = COALESCE($2, corrective_action),
               corrective_action_attachment = COALESCE($3, corrective_action_attachment),
               corrective_action_attachment_name = COALESCE($4, corrective_action_attachment_name)
           WHERE id = $1
           RETURNING *;`,
          [
            id,
            corrective_action || null,
            corrective_action_attachment || null,
            corrective_action_attachment_name || null,
          ],
        );
        if (result.rowCount === 0) {
          return res.status(404).json({ success: false, error: 'Defect not found' });
        }
        return res.status(200).json({ success: true, defect: result.rows[0] });
      }

      return res.status(400).json({ success: false, error: 'Invalid or missing action parameter' });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Database error';
      return res.status(500).json({ success: false, error: message });
    }
  });

  app.post('/api/resolve-defect', async (req: Request, res: Response) => {
    const db = getPool();
    if (!db) return dbUnavailable(res);
    try {
      await ensureEquipmentDefectsSchemaHelper(db);
      const {
        id,
        corrective_action,
        corrective_action_attachment,
        corrective_action_attachment_name,
      } = req.body;
      if (!id) {
        return res.status(400).json({ success: false, error: 'Defect ID is required' });
      }
      const result = await db.query(
        `UPDATE equipment_defects
         SET status = 'Closed',
             verified_at = NOW(),
             corrective_action = COALESCE($2, corrective_action),
             corrective_action_attachment = COALESCE($3, corrective_action_attachment),
             corrective_action_attachment_name = COALESCE($4, corrective_action_attachment_name)
         WHERE id = $1
         RETURNING *;`,
        [
          id,
          corrective_action || null,
          corrective_action_attachment || null,
          corrective_action_attachment_name || null,
        ],
      );
      if (result.rowCount === 0) {
        return res.status(404).json({ success: false, error: 'Defect not found' });
      }
      return res.status(200).json({ success: true, defect: result.rows[0] });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Database error';
      return res.status(500).json({ success: false, error: message });
    }
  });

  app.post('/api/save-defect', async (req: Request, res: Response) => {
    const db = getPool();
    if (!db) return dbUnavailable(res);
    try {
      await ensureEquipmentDefectsSchemaHelper(db);
      const {
        equipment_name,
        operator_name,
        defect_description,
        severity,
        verified_by,
        image_url,
        ai_analysis,
        corrective_action,
        target_date,
        corrective_action_attachment,
        corrective_action_attachment_name,
      } = req.body;
      if (!equipment_name || !defect_description) {
        return res.status(400).json({ success: false, error: 'Equipment name and defect description are required.' });
      }
      const serializedAi =
        ai_analysis === undefined || ai_analysis === null
          ? null
          : typeof ai_analysis === 'string'
            ? ai_analysis
            : JSON.stringify(ai_analysis);
      const result = await db.query(
        `INSERT INTO equipment_defects (equipment_name, operator_name, defect_description, severity, status, verified_by, image_url, ai_analysis, corrective_action, target_date, corrective_action_attachment, corrective_action_attachment_name, created_at)
         VALUES ($1, $2, $3, $4, 'Open', $5, $6, $7, $8, $9, $10, $11, NOW())
         RETURNING id;`,
        [
          equipment_name,
          operator_name || 'Unknown Operator',
          defect_description,
          severity || 'Moderate',
          verified_by || null,
          image_url || null,
          serializedAi,
          corrective_action || null,
          target_date || null,
          corrective_action_attachment || null,
          corrective_action_attachment_name || null,
        ],
      );

      let notifications: unknown = null;
      try {
        notifications = await notifyDefectLogged(db, {
          equipment_name,
          operator_name: operator_name || 'Unknown Operator',
          defect_description,
          severity: severity || 'Moderate',
          corrective_action: corrective_action || null,
          target_date: target_date || null,
          ai_analysis,
        });
      } catch (notifyErr) {
        console.error('Non-blocking defect alert dispatch error:', notifyErr);
      }

      return res.status(200).json({
        success: true,
        message: 'Defect logged successfully with lifecycle tracking.',
        defectId: result.rows[0].id,
        notifications,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Database error';
      return res.status(500).json({ success: false, error: message });
    }
  });

  app.post('/api/analyze-defect', async (req: Request, res: Response) => {
    const ai = getAiClient();
    if (!ai) {
      return res.status(500).json({ success: false, error: 'GEMINI_API_KEY is missing from Environment Variables.' });
    }

    try {
      const { imageBase64, mimeType, equipmentName, notes } = req.body || {};
      if (typeof imageBase64 !== 'string' || !imageBase64.trim()) {
        return res.status(400).json({ success: false, error: 'A defect image is required for AI analysis.' });
      }

      const dataUrlMatch = imageBase64.trim().match(/^data:([^;]+);base64,(.+)$/);
      const resolvedMimeType =
        (typeof mimeType === 'string' && mimeType.trim()) ||
        (dataUrlMatch?.[1] ? dataUrlMatch[1] : 'image/jpeg');
      const cleanBase64 = dataUrlMatch ? dataUrlMatch[2] : imageBase64.trim();

      const equipmentContext =
        typeof equipmentName === 'string' && equipmentName.trim()
          ? ` Equipment / area: ${equipmentName.trim()}.`
          : '';
      const notesContext =
        typeof notes === 'string' && notes.trim()
          ? ` Operator notes: "${notes.trim()}".`
          : '';

      const interaction = await ai.interactions.create({
        model: 'gemini-helium',
        system_instruction:
          'You are an experienced estate machinery, infrastructure, and Occupational Health & Safety (OHS) inspector for Cathkin Estates HOA. Inspect defect photos clearly, accurately, and practically.',
        input: [
          {
            type: 'image',
            mime_type: resolvedMimeType,
            data: cleanBase64,
          },
          {
            type: 'text',
            text: `Analyze this equipment or site defect photo.${equipmentContext}${notesContext} Identify the visible defect, assess its severity (Minor, Moderate, or Critical), describe the safety/operational risk, and recommend a practical corrective action.`,
          },
        ],
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              defect_summary: {
                type: 'string',
                description: 'Concise 1-2 sentence description of the defect visible in the photo.',
              },
              severity: {
                type: 'string',
                enum: ['Minor', 'Moderate', 'Critical'],
                description: 'Defect severity level.',
              },
              safety_risk: {
                type: 'string',
                description: 'Immediate operational hazard or lock-out guidance.',
              },
              recommended_action: {
                type: 'string',
                description: 'Recommended repair or corrective action.',
              },
            },
            required: ['defect_summary', 'severity', 'safety_risk', 'recommended_action'],
          },
        },
        store: false,
      });

      const rawText = (interaction.output_text || '').trim();
      const cleanedJson = rawText.replace(/```json/g, '').replace(/```/g, '').trim();
      const analysis = JSON.parse(cleanedJson || '{}');

      return res.status(200).json({ success: true, analysis });
    } catch (err: unknown) {
      console.error('AI defect analysis error:', err);
      const formatted = formatGeminiError(err, 'AI defect analysis error');
      return res.status(formatted.status).json({
        success: false,
        error: formatted.message,
      });
    }
  });

  // =========================================================================
  // Inspection Logs
  // =========================================================================
  app.get('/api/inspection-logs', async (_req: Request, res: Response) => {
    const db = getPool();
    if (!db) return res.status(200).json([]);
    try {
      await ensureInspectionLogsSchema(db);
      const result = await db.query(`
        SELECT id, log_date, hours_meter as hours, operator_name as operator,
               manager_initials as manager, ppe_data as ppe,
               results_data as results, defects_data as defects,
               inspection_type, checklist_type, created_at
        FROM inspection_logs
        ORDER BY id DESC;
      `);
      return res.status(200).json(result.rows);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Database error';
      return res.status(500).json({ error: message });
    }
  });

  app.post('/api/inspection-logs', async (req: Request, res: Response) => {
    const db = getPool();
    if (!db) return dbUnavailable(res);
    try {
      await ensureInspectionLogsSchema(db);
      const { logDate, hours, operator, manager, ppe, results, defects, inspectionType, checklist_type } = req.body;
      const normalizedChecklistType =
        typeof checklist_type === 'string' && checklist_type.trim() ? checklist_type.trim().toLowerCase() : 'tractor';
      const result = await db.query(
        `INSERT INTO inspection_logs (log_date, hours_meter, operator_name, manager_initials, ppe_data, results_data, defects_data, inspection_type, checklist_type)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING id, log_date, hours_meter as hours, operator_name as operator, manager_initials as manager, ppe_data as ppe, results_data as results, defects_data as defects, inspection_type, checklist_type;`,
        [
          logDate,
          hours,
          operator,
          manager,
          JSON.stringify(ppe ?? {}),
          JSON.stringify(results ?? []),
          JSON.stringify(defects ?? []),
          inspectionType || 'Daily',
          normalizedChecklistType,
        ],
      );
      return res.status(201).json({ success: true, log: result.rows[0] });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Database error';
      return res.status(500).json({ error: message });
    }
  });

  // =========================================================================
  // Notification Contacts, Dispatch Logs & Weekly Checklist Report
  // =========================================================================
  app.get('/api/notification-contacts', async (_req: Request, res: Response) => {
    const db = getPool();
    const configStatus = {
      emailConfigured: Boolean(process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD),
      telegramConfigured: Boolean(process.env.TELEGRAM_BOT_TOKEN?.trim()),
    };
    if (!db) return res.status(200).json({ success: true, contacts: [], configStatus });
    try {
      await ensureNotificationSchema(db);
      const result = await db.query('SELECT * FROM notification_contacts ORDER BY full_name ASC, id ASC;');
      return res.status(200).json({ success: true, contacts: result.rows, configStatus });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Database error';
      return res.status(500).json({ success: false, error: message });
    }
  });

  app.get('/api/telegram-chats', async (_req: Request, res: Response) => {
    const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim();
    if (!botToken) {
      return res.status(200).json({
        success: false,
        skipped: true,
        error: 'TELEGRAM_BOT_TOKEN is not configured in Settings > Secrets.',
        chats: [],
      });
    }
    try {
      const [meRes, updatesRes] = await Promise.all([
        fetch(`https://api.telegram.org/bot${botToken}/getMe`),
        fetch(`https://api.telegram.org/bot${botToken}/getUpdates?limit=40`),
      ]);
      const meData = (await meRes.json()) as {
        ok?: boolean;
        result?: { username?: string; first_name?: string };
      };
      type TelegramChatInfo = {
        id: number;
        type: string;
        title?: string;
        first_name?: string;
        last_name?: string;
        username?: string;
      };
      const updatesData = (await updatesRes.json()) as {
        ok?: boolean;
        description?: string;
        result?: Array<{
          message?: { chat?: TelegramChatInfo };
          edited_message?: { chat?: TelegramChatInfo };
          channel_post?: { chat?: TelegramChatInfo };
          my_chat_member?: { chat?: TelegramChatInfo };
        }>;
      };
      if (!updatesRes.ok || !updatesData?.ok) {
        return res.status(502).json({
          success: false,
          error: updatesData?.description || 'Failed to read Telegram bot updates.',
          chats: [],
        });
      }

      const chatMap = new Map<
        string,
        { chatId: string; type: string; label: string; username?: string }
      >();
      for (const upd of updatesData.result || []) {
        const chat =
          upd.message?.chat ||
          upd.edited_message?.chat ||
          upd.channel_post?.chat ||
          upd.my_chat_member?.chat;
        if (!chat || chat.id === undefined || chat.id === null) continue;
        const chatId = String(chat.id);
        if (chatMap.has(chatId)) continue;
        const displayName =
          chat.title ||
          [chat.first_name, chat.last_name].filter(Boolean).join(' ').trim() ||
          (chat.username ? `@${chat.username}` : `Chat ${chatId}`);
        chatMap.set(chatId, {
          chatId,
          type: chat.type || 'private',
          label: displayName,
          username: chat.username,
        });
      }

      return res.status(200).json({
        success: true,
        botUsername: meData?.ok ? meData.result?.username || null : null,
        chats: Array.from(chatMap.values()),
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Telegram lookup error';
      return res.status(500).json({ success: false, error: message, chats: [] });
    }
  });

  app.post('/api/notification-contacts', async (req: Request, res: Response) => {
    const db = getPool();
    if (!db) return dbUnavailable(res);
    try {
      await ensureNotificationSchema(db);
      const fullName = typeof req.body?.full_name === 'string' ? req.body.full_name.trim() : '';
      const roleTitle = typeof req.body?.role_title === 'string' ? req.body.role_title.trim() : '';
      const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
      const mobileNumber = typeof req.body?.mobile_number === 'string' ? req.body.mobile_number.trim() : '';
      const rawTelegram = typeof req.body?.telegram_chat_id === 'string' ? req.body.telegram_chat_id.trim() : '';
      const telegramChatId = rawTelegram ? normalizeTelegramChatId(rawTelegram) : '';

      if (!fullName) {
        return res.status(400).json({ success: false, error: 'Full name is required.' });
      }
      if (!email && !mobileNumber && !telegramChatId) {
        return res.status(400).json({
          success: false,
          error: 'Provide at least an email address, mobile number, or Telegram Chat ID.',
        });
      }

      const notifyEmail = req.body?.notify_email !== false;
      const notifyTelegram = req.body?.notify_telegram !== false;
      const alertOnDefect = req.body?.alert_on_defect !== false;
      const alertOnWeekly = req.body?.alert_on_weekly !== false;
      const isActive = req.body?.is_active !== false;

      const result = await db.query(
        `INSERT INTO notification_contacts
         (full_name, role_title, email, mobile_number, telegram_chat_id, notify_email, notify_telegram, notify_whatsapp, alert_on_defect, alert_on_weekly, is_active, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, FALSE, $8, $9, $10, NOW(), NOW())
         RETURNING *;`,
        [
          fullName,
          roleTitle || null,
          email || null,
          mobileNumber || null,
          telegramChatId || null,
          notifyEmail,
          notifyTelegram,
          alertOnDefect,
          alertOnWeekly,
          isActive,
        ],
      );
      return res.status(201).json({ success: true, contact: result.rows[0] });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Database error';
      return res.status(500).json({ success: false, error: message });
    }
  });

  const handleUpdateNotificationContact = async (req: Request, res: Response) => {
    const db = getPool();
    if (!db) return dbUnavailable(res);
    try {
      await ensureNotificationSchema(db);
      const idParam = req.params.id ?? req.body?.id;
      if (!idParam) {
        return res.status(400).json({ success: false, error: 'Contact ID is required.' });
      }
      const fullName = typeof req.body?.full_name === 'string' ? req.body.full_name.trim() : '';
      const roleTitle = typeof req.body?.role_title === 'string' ? req.body.role_title.trim() : '';
      const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
      const mobileNumber = typeof req.body?.mobile_number === 'string' ? req.body.mobile_number.trim() : '';
      const rawTelegram = typeof req.body?.telegram_chat_id === 'string' ? req.body.telegram_chat_id.trim() : '';
      const telegramChatId = rawTelegram ? normalizeTelegramChatId(rawTelegram) : '';

      if (!fullName) {
        return res.status(400).json({ success: false, error: 'Full name is required.' });
      }
      if (!email && !mobileNumber && !telegramChatId) {
        return res.status(400).json({
          success: false,
          error: 'Provide at least an email address, mobile number, or Telegram Chat ID.',
        });
      }

      const result = await db.query(
        `UPDATE notification_contacts
         SET full_name = $1,
             role_title = $2,
             email = $3,
             mobile_number = $4,
             telegram_chat_id = $5,
             notify_email = $6,
             notify_telegram = $7,
             alert_on_defect = $8,
             alert_on_weekly = $9,
             is_active = $10,
             updated_at = NOW()
         WHERE id = $11
         RETURNING *;`,
        [
          fullName,
          roleTitle || null,
          email || null,
          mobileNumber || null,
          telegramChatId || null,
          req.body?.notify_email !== false,
          req.body?.notify_telegram !== false,
          req.body?.alert_on_defect !== false,
          req.body?.alert_on_weekly !== false,
          req.body?.is_active !== false,
          idParam,
        ],
      );
      if (result.rowCount === 0) {
        return res.status(404).json({ success: false, error: 'Notification contact not found.' });
      }
      return res.status(200).json({ success: true, contact: result.rows[0] });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Database error';
      return res.status(500).json({ success: false, error: message });
    }
  };

  app.put('/api/notification-contacts', handleUpdateNotificationContact);
  app.put('/api/notification-contacts/:id', handleUpdateNotificationContact);

  const handleDeleteNotificationContact = async (req: Request, res: Response) => {
    const db = getPool();
    if (!db) return dbUnavailable(res);
    try {
      await ensureNotificationSchema(db);
      const idParam = req.params.id ?? (typeof req.query.id === 'string' ? req.query.id : undefined) ?? req.body?.id;
      if (!idParam) {
        return res.status(400).json({ success: false, error: 'Contact ID is required.' });
      }
      const result = await db.query('DELETE FROM notification_contacts WHERE id = $1 RETURNING *;', [idParam]);
      if (result.rowCount === 0) {
        return res.status(404).json({ success: false, error: 'Notification contact not found.' });
      }
      return res.status(200).json({ success: true, deleted: result.rows[0] });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Database error';
      return res.status(500).json({ success: false, error: message });
    }
  };

  app.delete('/api/notification-contacts', handleDeleteNotificationContact);
  app.delete('/api/notification-contacts/:id', handleDeleteNotificationContact);

  app.post('/api/notification-contacts/test', async (req: Request, res: Response) => {
    const db = getPool();
    if (!db) return dbUnavailable(res);
    try {
      const contactId = req.body?.contactId ? Number(req.body.contactId) : null;
      const delivery = await dispatchChecklistNotifications(db, {
        eventType: 'test_notification',
        subject: 'Test Checklist Notification',
        emailTitle: 'Test Notification — Cathkin OHS Checklists',
        emailHtml: `<p>This is a test notification confirming your email alert channel is active for Cathkin Estates OHS checklists.</p>`,
        telegramText: `✅ Cathkin OHS Test Notification\nYour Telegram checklist alert channel is connected and active.`,
        contactId,
      });
      return res.status(200).json({ success: true, delivery });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Test notification error';
      return res.status(500).json({ success: false, error: message });
    }
  });

  app.get('/api/notification-logs', async (_req: Request, res: Response) => {
    const db = getPool();
    if (!db) return res.status(200).json({ success: true, logs: [] });
    try {
      await ensureNotificationSchema(db);
      const result = await db.query('SELECT * FROM notification_logs ORDER BY created_at DESC, id DESC LIMIT 30;');
      return res.status(200).json({ success: true, logs: result.rows });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Database error';
      return res.status(500).json({ success: false, error: message });
    }
  });

  const handleWeeklyChecklistReport = async (req: Request, res: Response) => {
    const db = getPool();
    if (!db) {
      if (req.method === 'GET' && req.query.send !== 'true' && req.query.trigger !== 'cron') {
        return res.status(200).json({
          success: true,
          report: {
            periodStart: '',
            periodEnd: '',
            totalLogged: 0,
            totalActiveSuites: 0,
            coveredSuitesCount: 0,
            missingSuitesCount: 0,
            totalDefectsLogged: 0,
            unmappedLogsCount: 0,
            suiteBreakdown: [],
            missingSuites: [],
          },
        });
      }
      return dbUnavailable(res);
    }

    try {
      const isCron = req.query.trigger === 'cron' || req.body?.trigger === 'cron';
      const shouldSend = req.method === 'POST' || req.query.send === 'true' || isCron;

      if (isCron && process.env.CRON_SECRET) {
        const authHeader = req.headers.authorization || '';
        const querySecret = typeof req.query.secret === 'string' ? req.query.secret : '';
        const validBearer = authHeader === `Bearer ${process.env.CRON_SECRET}`;
        const validQuery = querySecret === process.env.CRON_SECRET;
        if (!validBearer && !validQuery) {
          return res.status(401).json({ success: false, error: 'Unauthorized cron request.' });
        }
      }

      const report = await buildWeeklyChecklistSummary(db);
      if (!shouldSend) {
        return res.status(200).json({ success: true, report });
      }

      const missingListHtml =
        report.missingSuites.length > 0
          ? `<ul style="margin: 6px 0; padding-left: 18px; color: #9b2c2c;">${report.missingSuites
              .map((s) => `<li><strong>${escapeHtmlServer(s.title)}</strong> (0 logs in past 7 days)</li>`)
              .join('')}</ul>`
          : `<p style="color: #166534; font-weight: 600;">All active inspection suites have at least 1 checklist logged this week.</p>`;

      const breakdownRowsHtml = report.suiteBreakdown
        .map(
          (s) => `
          <tr>
            <td style="padding: 6px 10px; border: 1px solid #cbd5e0;">${escapeHtmlServer(s.title)}</td>
            <td style="padding: 6px 10px; border: 1px solid #cbd5e0; text-align: center;">${s.loggedCount}</td>
            <td style="padding: 6px 10px; border: 1px solid #cbd5e0;">${s.isMissing ? '<strong style="color:#c53030;">MISSING</strong>' : '<span style="color:#166534;">Logged</span>'}</td>
          </tr>`,
        )
        .join('');

      const emailHtml = `
        <p><strong>Reporting Period:</strong> ${escapeHtmlServer(report.periodStart)} to ${escapeHtmlServer(report.periodEnd)}</p>
        <p><strong>Total Checklists Logged:</strong> ${report.totalLogged} &nbsp;|&nbsp; <strong>Defects Logged:</strong> ${report.totalDefectsLogged} &nbsp;|&nbsp; <strong>Missing Active Suites:</strong> ${report.missingSuitesCount}</p>
        <h4 style="margin: 14px 0 6px 0; color: #1a365d;">Missing Checklists (Zero Logs This Week)</h4>
        ${missingListHtml}
        <h4 style="margin: 14px 0 6px 0; color: #1a365d;">Breakdown by Active Suite</h4>
        <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
          <thead>
            <tr style="background: #f7fafc;">
              <th style="padding: 6px 10px; border: 1px solid #cbd5e0; text-align: left;">Inspection Suite</th>
              <th style="padding: 6px 10px; border: 1px solid #cbd5e0; text-align: center;">Logs (7d)</th>
              <th style="padding: 6px 10px; border: 1px solid #cbd5e0; text-align: left;">Status</th>
            </tr>
          </thead>
          <tbody>${breakdownRowsHtml}</tbody>
        </table>
      `;

      const missingTgText =
        report.missingSuites.length > 0
          ? `Missing Suites (0 logs):\n${report.missingSuites.map((s) => `• ${s.title}`).join('\n')}`
          : `Missing Suites: None (all active suites logged)`;

      const suiteCountsTgText = report.suiteBreakdown
        .map((s) => `• ${s.title}: ${s.loggedCount}`)
        .join('\n');

      const telegramText = [
        `📊 Cathkin OHS Weekly Checklist Report`,
        `Period: ${report.periodStart} to ${report.periodEnd}`,
        `Checklists Logged: ${report.totalLogged} | Defects: ${report.totalDefectsLogged}`,
        '',
        missingTgText,
        '',
        suiteCountsTgText ? `Suite Counts:\n${suiteCountsTgText}` : '',
      ]
        .filter((line) => line !== undefined)
        .join('\n')
        .trim();

      const delivery = await dispatchChecklistNotifications(db, {
        eventType: 'weekly_report',
        subject: `Weekly Checklist Report (${report.totalLogged} Logged, ${report.missingSuitesCount} Missing)`,
        emailTitle: 'Weekly Checklist Compliance Report',
        emailHtml,
        telegramText,
      });

      return res.status(200).json({ success: true, report, delivery });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Weekly report error';
      return res.status(500).json({ success: false, error: message });
    }
  };

  app.get('/api/weekly-checklist-report', handleWeeklyChecklistReport);
  app.post('/api/weekly-checklist-report', handleWeeklyChecklistReport);

  app.get('/api/inspection-logs/:id', async (req: Request, res: Response) => {
    const db = getPool();
    if (!db) return dbUnavailable(res);
    try {
      const result = await db.query(
        `SELECT id, log_date, hours_meter as hours, operator_name as operator,
                manager_initials as manager, ppe_data as ppe,
                results_data as results, defects_data as defects,
                inspection_type, created_at
         FROM inspection_logs
         WHERE id = $1;`,
        [req.params.id],
      );
      if (result.rowCount === 0) {
        return res.status(404).json({ error: 'Inspection log not found' });
      }
      return res.status(200).json(result.rows[0]);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Database error';
      return res.status(500).json({ error: message });
    }
  });

  app.patch('/api/inspection-logs/:id/closeout', async (req: Request, res: Response) => {
    const db = getPool();
    if (!db) return dbUnavailable(res);
    try {
      const { manager_signoff } = req.body;
      const result = await db.query(
        `UPDATE inspection_logs
         SET manager_initials = COALESCE($2, manager_initials)
         WHERE id = $1
         RETURNING id, log_date, hours_meter as hours, operator_name as operator, manager_initials as manager, inspection_type;`,
        [req.params.id, manager_signoff || null],
      );
      if (result.rowCount === 0) {
        return res.status(404).json({ success: false, error: 'Inspection log not found' });
      }
      return res.status(200).json({ success: true, log: result.rows[0] });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Database error';
      return res.status(500).json({ success: false, error: message });
    }
  });

  // =========================================================================
  // Analyze Checklist (Gemini Vision)
  // =========================================================================
  app.post('/api/analyze-checklist', async (req: Request, res: Response) => {
    const ai = getAiClient();
    if (!ai) {
      return res.status(500).json({ success: false, error: 'GEMINI_API_KEY is missing from Environment Variables.' });
    }

    try {
      const { images } = req.body;
      if (!images || images.length === 0) {
        return res.status(400).json({ error: 'No images provided for analysis.' });
      }

      const imageParts = images.map((img: { imageBase64: string; mimeType?: string }) => ({
        inlineData: {
          data: img.imageBase64.replace(/^data:image\/\w+;base64,/, ''),
          mimeType: img.mimeType || 'image/jpeg',
        },
      }));

      const response = await ai.models.generateContent({
        model: 'gemini-helium',
        contents: [
          ...imageParts,
          {
            text: `Analyze this multi-page completed Massey Ferguson 268 Xtra Tractor & Slasher inspection checklist document.
Extract the header details and all checklist items into a strict JSON object with:
- 'log_date' (Format as YYYY-MM-DD, e.g., from '17/08/2026' extract '2026-08-17')
- 'hours_meter' (string, e.g., '05036')
- 'operator_name' (string)
- 'manager_initials' (string)
- 'results': An array of objects for each checklist item found across all pages. IMPORTANT: Deduplicate any repeated line items so each unique component is only listed once. Each object needs:
  - 'component': name of the part/check item
  - 'status': 'Pass', 'Fail', or 'N/A'
  - 'note': any handwritten comments (e.g., 'oil full, coolant full' or 'badly damaged')
Return ONLY valid JSON with no extra commentary.`,
          },
        ],
      });

      const textResponse = response.text ? response.text.trim() : '';
      const jsonString = textResponse.replace(/```json/g, '').replace(/```/g, '').trim();
      const extractedData = JSON.parse(jsonString);

      return res.status(200).json({ success: true, extraction: extractedData });
    } catch (err: unknown) {
      console.error('AI checklist analysis error:', err);
      const formatted = formatGeminiError(err, 'AI checklist analysis error');
      return res.status(formatted.status).json({ success: false, error: formatted.message });
    }
  });

  // =========================================================================
  // Incidents (GAR Annexure 1 & AI Analysis)
  // =========================================================================
  app.all('/api/incidents', async (req: Request, res: Response) => {
    const action = (typeof req.query.action === 'string' ? req.query.action : undefined) || req.body?.action;
    const db = getPool();
    const ai = getAiClient();

    try {
      if (req.method === 'GET' && action === 'list') {
        if (!db) return res.status(200).json({ success: true, incidents: [] });
        const result = await db.query(`SELECT * FROM incident_register WHERE status != 'Closed' ORDER BY incident_date DESC;`);
        return res.status(200).json({ success: true, incidents: result.rows });
      }

      if (req.method === 'GET' && action === 'history') {
        if (!db) return res.status(200).json({ success: true, incidents: [] });
        const result = await db.query(`SELECT * FROM incident_register WHERE status = 'Closed' ORDER BY verified_at DESC;`);
        return res.status(200).json({ success: true, incidents: result.rows });
      }

      if (req.method === 'POST' && action === 'analyze-intake') {
        if (!ai) {
          return res.status(500).json({ success: false, error: 'GEMINI_API_KEY is missing from Environment Variables.' });
        }
        const { images } = req.body;
        const imageParts = (images || []).map((img: { imageBase64: string; mimeType?: string }) => {
          let base64Data = img.imageBase64;
          if (base64Data.includes(',')) {
            base64Data = base64Data.split(',')[1];
          }
          return {
            inlineData: {
              data: base64Data,
              mimeType: img.mimeType || 'image/jpeg',
            },
          };
        });

        const response = await ai.models.generateContent({
          model: 'gemini-3.5-flash-lite',
          contents: [
            ...imageParts,
            {
              text: `Analyze these incident or hazard photos (up to 5 provided) for an OHS estate register. Synthesize the visual evidence and return strict JSON with keys:
"incident_type" (choose strictly from: Injury, Occupational Illness, Property Damage, Near-Miss),
"location" (suggest estate area if visible, else general),
"description" (detailed professional safety description covering all visual angles provided),
"severity" (choose strictly from: Minor, Moderate, Severe, Reportable (Section 24)),
"corrective_action" (suggested CAPA),
"responsible_person" (suggest role like Estate Manager or Maintenance Lead).`,
            },
          ],
          config: { responseMimeType: 'application/json' },
        });

        return res.status(200).json({ success: true, analysis: JSON.parse(response.text || '{}') });
      }

      if (req.method === 'POST' && action === 'analyze-close') {
        if (!ai) {
          return res.status(500).json({ success: false, error: 'GEMINI_API_KEY is missing from Environment Variables.' });
        }
        const { images, description, corrective_action } = req.body;
        const imageParts = (images || []).map((img: { imageBase64: string; mimeType?: string }) => {
          let base64Data = img.imageBase64;
          if (base64Data.includes(',')) {
            base64Data = base64Data.split(',')[1];
          }
          return {
            inlineData: {
              data: base64Data,
              mimeType: img.mimeType || 'image/jpeg',
            },
          };
        });

        const response = await ai.models.generateContent({
          model: 'gemini-helium',
          contents: [
            ...imageParts,
            {
              text: `You are an OHS compliance auditor. Evaluate these remediation/close-out photos against the original incident description: "${description}" and planned corrective action: "${corrective_action}".
Return strict JSON with keys:
"satisfactory" (boolean true or false),
"assessment_notes" (detailed justification explaining why the fix is satisfactory or what deficiencies remain across the provided images).`,
            },
          ],
          config: { responseMimeType: 'application/json' },
        });

        return res.status(200).json({ success: true, evaluation: JSON.parse(response.text || '{}') });
      }

      if (action === 'check-deadlines') {
        if (!db) return dbUnavailable(res);
        let nearingCount = 0;
        let overdueCount = 0;

        const nearingRes = await db.query(`
          SELECT * FROM incident_register
          WHERE status = 'Open'
            AND expected_close_date = CURRENT_DATE + INTERVAL '3 days';
        `);

        if ((nearingRes.rowCount ?? 0) > 0) {
          const nearingRoles = await getEmailsByRoles(db, ['Admin', 'Manager', 'Tester']);
          for (const inc of nearingRes.rows) {
            const recipients = [...new Set([...nearingRoles])].filter(Boolean);
            if (recipients.length > 0) {
              await sendNotification({
                to: recipients,
                subject: `Reminder: Incident #${inc.id} Nearing Deadline`,
                title: '⏳ CAPA Deadline Approaching',
                bodyHtml: `
                  <p>Incident <strong>#${inc.id}</strong> (${inc.incident_type} at <strong>${inc.location}</strong>) is scheduled for completion on <strong>${inc.expected_close_date}</strong> (3 days remaining).</p>
                  <p><strong>Assigned Responsible Person:</strong> ${inc.responsible_person || 'Unassigned'}</p>
                  <p><strong>Planned Action:</strong> ${inc.corrective_action || 'None recorded'}</p>
                `,
              });
              nearingCount++;
            }
          }
        }

        const overdueRes = await db.query(`
          SELECT * FROM incident_register
          WHERE status = 'Open'
            AND expected_close_date < CURRENT_DATE;
        `);

        if ((overdueRes.rowCount ?? 0) > 0) {
          const overdueRoles = await getEmailsByRoles(db, ['Admin', 'Manager', 'HSE', 'Board', 'Tester']);
          for (const inc of overdueRes.rows) {
            const recipients = [...new Set([inc.reporter_email, ...overdueRoles])].filter(Boolean);
            if (recipients.length > 0) {
              await sendNotification({
                to: recipients,
                subject: `OVERDUE ESCALATION: Incident #${inc.id}`,
                title: '⚠️ Overdue Remediation Escalation',
                bodyHtml: `
                  <p>Incident <strong>#${inc.id}</strong> at <strong>${inc.location}</strong> has passed its scheduled close-out date of <strong>${inc.expected_close_date}</strong>.</p>
                  <p><strong>Type / Severity:</strong> ${inc.incident_type} | ${inc.severity}</p>
                  <p><strong>Assigned Responsible Person:</strong> ${inc.responsible_person || 'Unassigned'}</p>
                  <p><strong>Description:</strong> ${inc.description}</p>
                `,
              });
              overdueCount++;
            }
          }
        }

        return res.status(200).json({
          success: true,
          nearingNotified: nearingCount,
          overdueNotified: overdueCount,
        });
      }

      if (req.method === 'POST' && action === 'create') {
        if (!db) return dbUnavailable(res);
        const {
          incident_date,
          expected_close_date,
          reported_by,
          reporter_email,
          incident_type,
          location,
          description,
          severity,
          corrective_action,
          responsible_person,
          incident_image_url,
        } = req.body;

        const result = await db.query(
          `INSERT INTO incident_register (
             incident_date, expected_close_date, reported_by, reporter_email,
             incident_type, location, description, severity, corrective_action,
             responsible_person, status, incident_image_url
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'Open', $11) RETURNING *;`,
          [
            incident_date,
            expected_close_date,
            reported_by,
            reporter_email,
            incident_type,
            location,
            description,
            severity,
            corrective_action,
            responsible_person,
            incident_image_url,
          ],
        );

        const newInc = result.rows[0];
        const roleEmails = await getEmailsByRoles(db, ['Admin', 'Manager', 'HSE', 'Board', 'Tester']);
        const recipients = [...new Set([reporter_email, ...roleEmails])].filter(Boolean);

        await sendNotification({
          to: recipients,
          subject: `New Incident Logged: ${incident_type} (${location})`,
          title: '🚨 New Incident Logged',
          bodyHtml: `
            <p><strong>Reporter:</strong> ${reported_by} (${reporter_email || 'No email provided'})</p>
            <p><strong>Type:</strong> ${incident_type} | <strong>Severity:</strong> ${severity}</p>
            <p><strong>Location:</strong> ${location}</p>
            <p><strong>Expected Close-Out Date:</strong> ${expected_close_date}</p>
            <p><strong>Description:</strong><br>${description}</p>
            <p><strong>CAPA / Corrective Action:</strong><br>${corrective_action || 'Pending initial review'}</p>
          `,
        });

        return res.status(200).json({ success: true, incident: newInc });
      }

      if (req.method === 'POST' && action === 'close') {
        if (!db) return dbUnavailable(res);
        const { id, close_image_url, ai_close_assessment, verified_by } = req.body;

        const result = await db.query(
          `UPDATE incident_register SET status = 'Closed', verified_at = NOW(), close_image_url = $2, ai_close_assessment = $3 WHERE id = $1 RETURNING *;`,
          [id, close_image_url, ai_close_assessment],
        );

        const closedInc = result.rows[0];
        let aiFindingsText = 'No detailed AI notes provided.';
        let aiStatusBadge = '';

        if (ai_close_assessment) {
          try {
            const parsedAi =
              typeof ai_close_assessment === 'string' ? JSON.parse(ai_close_assessment) : ai_close_assessment;
            aiFindingsText = parsedAi.assessment_notes || aiFindingsText;
            aiStatusBadge = parsedAi.satisfactory
              ? '<span style="background: #c6f6d5; color: #22543d; padding: 3px 8px; border-radius: 4px; font-weight: bold; font-size: 12px; display: inline-block; margin-bottom: 6px;">✅ Verification Approved</span>'
              : '<span style="background: #fed7d7; color: #742a2a; padding: 3px 8px; border-radius: 4px; font-weight: bold; font-size: 12px; display: inline-block; margin-bottom: 6px;">⚠️ Deficiencies Flagged</span>';
          } catch {
            aiFindingsText = String(ai_close_assessment);
          }
        }

        const roleEmails = await getEmailsByRoles(db, ['HSE', 'Board', 'Tester']);
        const recipients = [...new Set([closedInc?.reporter_email, ...roleEmails])].filter(Boolean);

        if (closedInc) {
          await sendNotification({
            to: recipients,
            subject: `Incident Verified & Closed: Ref #${closedInc.id}`,
            title: '✅ Incident Remediation Verified & Closed',
            bodyHtml: `
              <p>The following incident record has been officially verified and closed.</p>
              <p><strong>Incident Ref:</strong> #${closedInc.id}</p>
              <p><strong>Location:</strong> ${closedInc.location}</p>
              <p><strong>Verified By:</strong> ${verified_by || 'Estate Management'}</p>
              <div style="background: #f7fafc; border-left: 4px solid #2b6cb0; padding: 12px; margin: 16px 0; border-radius: 4px;">
                <strong style="color: #2b6cb0; display: block; margin-bottom: 6px;">🤖 AI Close-Out Verification Findings:</strong>
                <div>${aiStatusBadge}</div>
                <p style="margin: 0; font-size: 13px; color: #2d3748;">${aiFindingsText}</p>
              </div>
              <p><strong>Description:</strong> ${closedInc.description}</p>
            `,
          });
        }

        return res.status(200).json({ success: true, incident: closedInc });
      }

      return res.status(400).json({ success: false, error: 'Invalid action parameter' });
    } catch (err: unknown) {
      console.error('Incidents API Error:', err);
      const formatted = formatGeminiError(err, 'Database error');
      return res.status(formatted.status).json({ success: false, error: formatted.message });
    }
  });

  // =========================================================================
  // Risk Register (HIRA)
  // =========================================================================
  app.all('/api/risks', async (req: Request, res: Response) => {
    const db = getPool();
    if (!db) {
      if (req.method === 'GET') return res.status(200).json([]);
      return dbUnavailable(res);
    }

    try {
      if (req.method === 'GET') {
        const result = await db.query('SELECT * FROM risk_register ORDER BY id ASC');
        return res.status(200).json(result.rows);
      }
      if (req.method === 'POST') {
        const { activity, hazard, inherent_score, controls, residual_score } = req.body;
        const result = await db.query(
          `INSERT INTO risk_register (activity, hazard, inherent_score, controls, residual_score)
           VALUES ($1, $2, $3, $4, $5) RETURNING *;`,
          [activity, hazard, inherent_score, controls, residual_score],
        );
        return res.status(200).json(result.rows[0]);
      }
      if (req.method === 'PUT') {
        const { id, activity, hazard, inherent_score, controls, residual_score } = req.body;
        const result = await db.query(
          `UPDATE risk_register
           SET activity = $1, hazard = $2, inherent_score = $3, controls = $4, residual_score = $5
           WHERE id = $6 RETURNING *;`,
          [activity, hazard, inherent_score, controls, residual_score, id],
        );
        return res.status(200).json(result.rows[0]);
      }
      if (req.method === 'DELETE') {
        const id = req.query.id;
        await db.query('DELETE FROM risk_register WHERE id = $1', [id]);
        return res.status(200).json({ success: true });
      }
      return res.status(405).json({ error: `Method ${req.method} Not Allowed` });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Database error';
      return res.status(500).json({ error: message });
    }
  });

  // =========================================================================
  // Task Steps (High-Risk Task HIRA)
  // =========================================================================
  app.all('/api/task_steps', async (req: Request, res: Response) => {
    const db = getPool();
    if (!db) {
      if (req.method === 'GET') return res.status(200).json([]);
      return dbUnavailable(res);
    }

    try {
      if (req.method === 'GET') {
        const riskId = req.query.risk_id;
        if (riskId) {
          const result = await db.query('SELECT * FROM risk_steps WHERE risk_id = $1 ORDER BY id ASC', [riskId]);
          return res.status(200).json(result.rows);
        }
        const result = await db.query('SELECT * FROM risk_steps ORDER BY risk_id, id ASC');
        return res.status(200).json(result.rows);
      }
      if (req.method === 'POST') {
        const { risk_id, task_sequence, hazard, likelihood, severity, risk_score, controls } = req.body;
        const result = await db.query(
          `INSERT INTO risk_steps (risk_id, task_sequence, hazard, likelihood, severity, risk_score, controls)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *;`,
          [risk_id, task_sequence, hazard, likelihood, severity, risk_score, controls],
        );
        return res.status(200).json(result.rows[0]);
      }
      if (req.method === 'PUT') {
        const { id, task_sequence, hazard, likelihood, severity, risk_score, controls } = req.body;
        const result = await db.query(
          `UPDATE risk_steps
           SET task_sequence = $1, hazard = $2, likelihood = $3, severity = $4, risk_score = $5, controls = $6
           WHERE id = $7 RETURNING *;`,
          [task_sequence, hazard, likelihood, severity, risk_score, controls, id],
        );
        return res.status(200).json(result.rows[0]);
      }
      if (req.method === 'DELETE') {
        const id = req.query.id;
        await db.query('DELETE FROM risk_steps WHERE id = $1', [id]);
        return res.status(200).json({ success: true });
      }
      return res.status(405).json({ error: `Method ${req.method} Not Allowed` });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Database error';
      return res.status(500).json({ error: message });
    }
  });

  // =========================================================================
  // SOP Import & Management
  // =========================================================================
  app.all('/api/import-sop', async (req: Request, res: Response) => {
    const db = getPool();
    const ai = getAiClient();

    try {
      if (req.method === 'GET') {
        if (!db) {
          if (req.query.action === 'risks') return res.json({ success: true, risks: [] });
          if (req.query.slug) return res.status(404).json({ success: false, error: 'SOP not found' });
          return res.json({ success: true, sops: [] });
        }

        if (req.query.action === 'risks') {
          const risks = await db.query(
            'SELECT id, activity, hazard, inherent_score, residual_score FROM risk_register ORDER BY id ASC',
          );
          return res.json({ success: true, risks: risks.rows });
        }

        const slug = typeof req.query.slug === 'string' ? req.query.slug : '';
        if (slug) {
          const sop = await db.query(
            `SELECT s.*, r.activity, r.hazard, r.inherent_score, r.residual_score
             FROM sops s
             LEFT JOIN risk_register r ON s.risk_id = r.id
             WHERE s.slug = $1`,
            [slug],
          );
          if (sop.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'SOP not found' });
          }
          const record = sop.rows[0];
          return res.json({
            success: true,
            sop: {
              ...record,
              sections: record.sections_json,
              alerts: record.alert_json,
            },
          });
        }

        const allSops = await db.query(`
          SELECT s.id, s.slug, s.reference, s.title, s.category, s.risk_id, s.updated_at,
                 r.activity, r.inherent_score, r.residual_score
          FROM sops s
          LEFT JOIN risk_register r ON s.risk_id = r.id
          ORDER BY CAST(COALESCE(r.inherent_score, '0') AS INTEGER) DESC, s.reference ASC
        `);
        return res.json({ success: true, sops: allSops.rows });
      }

      if (req.method === 'POST') {
        if (!db) return dbUnavailable(res);
        if (!ai) {
          return res.status(500).json({ success: false, error: 'GEMINI_API_KEY is missing from Environment Variables.' });
        }

        const { fileBase64, mimeType, slug, category, risk_id } = req.body;
        if (!fileBase64 || !slug) {
          return res.status(400).json({ success: false, error: 'Missing file data or slug.' });
        }

        const base64Data = fileBase64.replace(/^data:.*;base64,/, '');
        const response = await ai.models.generateContent({
          model: 'gemini-3.5-flash-lite',
          contents: [
            {
              inlineData: {
                data: base64Data,
                mimeType: mimeType || 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
              },
            },
            {
              text: `Analyze this manual or SOP document thoroughly. Extract and return a strict JSON object with this exact schema:
{
  "reference": "SOP Code or Reference (e.g. SOP 01)",
  "title": "Document Title",
  "alert": {
    "type": "danger",
    "title": "Alert Title / Risk Category",
    "text": "Detailed warning description"
  } (or null if no alert box is present),
  "sections": [
    {
      "heading": "Section Heading",
      "items": ["bullet point 1", "bullet point 2"],
      "images": []
    }
  ]
}`,
            },
          ],
          config: { responseMimeType: 'application/json' },
        });

        const rawText = response.text || '{}';
        const cleanedText = rawText.replace(/```json\s*([\s\S]*?)\s*```/, '$1').replace(/```\s*([\s\S]*?)\s*```/, '$1').trim();
        const parsedData = JSON.parse(cleanedText);

        const dbResult = await db.query(
          `INSERT INTO sops (slug, reference, title, category, alert_json, sections_json, file_data, risk_id, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CURRENT_TIMESTAMP)
           ON CONFLICT (slug)
           DO UPDATE SET
             reference = EXCLUDED.reference,
             title = EXCLUDED.title,
             category = EXCLUDED.category,
             alert_json = EXCLUDED.alert_json,
             sections_json = EXCLUDED.sections_json,
             file_data = EXCLUDED.file_data,
             risk_id = EXCLUDED.risk_id,
             updated_at = CURRENT_TIMESTAMP
           RETURNING id;`,
          [
            slug,
            parsedData.reference || 'SOP GEN',
            parsedData.title || 'Standard Operating Procedure',
            category || 'Safe Work Procedures',
            parsedData.alert ? JSON.stringify(parsedData.alert) : null,
            JSON.stringify(parsedData.sections || []),
            fileBase64,
            risk_id ? parseInt(String(risk_id), 10) : null,
          ],
        );

        return res.status(200).json({
          success: true,
          sopId: dbResult.rows[0].id,
          title: parsedData.title,
          slug,
        });
      }

      return res.status(405).json({ success: false, error: 'Method not allowed' });
    } catch (err: unknown) {
      console.error('SOP Endpoint Error:', err);
      const message = err instanceof Error ? err.message : 'Database error';
      return res.status(500).json({ success: false, error: message });
    }
  });

  // =========================================================================
  // Verify User Authorization
  // =========================================================================
  app.post('/api/verify-user', async (req: Request, res: Response) => {
    const db = getPool();
    if (!db) {
      return res.status(503).json({
        authorized: false,
        message: 'Database is not configured. Please set DATABASE_URL in environment variables.',
      });
    }

    const { username, password, requiredRole } = req.body;
    try {
      const result = await db.query(
        'SELECT username, pin_hash, first_name, surname, role FROM estate_users WHERE username = $1',
        [username],
      );
      if (result.rows.length > 0) {
        const user = result.rows[0];
        if (user.pin_hash !== password) {
          return res.status(401).json({ authorized: false, message: 'Incorrect password.' });
        }
        if (requiredRole && user.role !== requiredRole && user.role !== 'Admin') {
          return res.status(403).json({ authorized: false, message: 'Insufficient role permissions. Requires Manager or Admin.' });
        }
        return res.json({
          authorized: true,
          firstName: user.first_name,
          surname: user.surname,
          fullName: `${user.first_name} ${user.surname}`,
          role: user.role,
        });
      }
      return res.status(401).json({ authorized: false, message: 'Username not found.' });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Database error';
      return res.status(500).json({ authorized: false, error: message });
    }
  });

  // Prevent unknown /api/* requests from falling through to Vite/static HTML
  app.all('/api/*', (_req: Request, res: Response) => {
    return res.status(404).json({ success: false, error: 'API endpoint not found' });
  });

  // Clean URL support for module pages without .html extension (e.g., /08_checklists_inspections -> /08_checklists_inspections.html)
  app.get('/:page', (req: Request, res: Response, next) => {
    const page = String(req.params.page || '');
    if (!/^[a-zA-Z0-9_-]+$/.test(page)) {
      return next();
    }
    const candidate = path.join(__dirname, `${page}.html`);
    if (fs.existsSync(candidate)) {
      return res.redirect(302, `/${page}.html`);
    }
    return next();
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));

    // Serve root module HTML files, style.css, and Reference documents in production
    app.get('/style.css', (_req: Request, res: Response) => {
      res.sendFile(path.join(__dirname, 'style.css'));
    });
    app.use('/Reference', express.static(path.join(__dirname, 'Reference')));
    app.get('/:page.html', (req: Request, res: Response, next) => {
      const page = String(req.params.page || '');
      if (page === 'index') {
        return res.sendFile(path.join(distPath, 'index.html'));
      }
      if (!/^[a-zA-Z0-9_-]+$/.test(page)) {
        return next();
      }
      const filePath = path.join(__dirname, `${page}.html`);
      if (fs.existsSync(filePath)) {
        return res.sendFile(filePath);
      }
      return next();
    });

    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
