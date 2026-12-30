import nodemailer from 'nodemailer';
import pg from 'pg';

const { Pool } = pg;

let pool = null;

function getPool() {
    const connectionString = process.env.DATABASE_URL?.trim();
    if (!connectionString) return null;
    if (!pool) {
        pool = new Pool({
            connectionString,
            ssl: { rejectUnauthorized: false },
        });
    }
    return pool;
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

function escapeHtmlServer(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function normalizeTelegramChatId(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('@')) return trimmed;
    return trimmed.replace(/[^\d-]/g, '');
}

async function sendEmailNotification({ to, subject, title, bodyHtml }) {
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
    } catch (err) {
        const message = err instanceof Error ? err.message : 'Failed to send email notification';
        console.error('Failed to send email notification:', err);
        return { ok: false, error: message };
    }
}

async function sendTelegramMessage({ chatId, textBody }) {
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
                text: String(textBody || '').slice(0, 4096),
                disable_web_page_preview: true,
            }),
        });
        const data = await response.json();
        if (!response.ok || !data?.ok) {
            const rawDesc = data?.description || `Telegram Bot API error (${response.status})`;
            const friendlyError = /chat not found/i.test(rawDesc)
                ? `Chat not found for ID "${normalizedChatId}". Telegram requires a numeric Chat ID (not a phone number), and the recipient must first press Start on the bot. Use Detect Chats on the Notification Contacts page.`
                : rawDesc;
            return { ok: false, error: friendlyError };
        }
        return { ok: true, messageId: data?.result?.message_id };
    } catch (err) {
        return {
            ok: false,
            error: err instanceof Error ? err.message : 'Telegram network error',
        };
    }
}

async function ensureNotificationSchema(dbPool) {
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
}

async function ensureInspectionLogsSchema(dbPool) {
    await dbPool.query(`
    ALTER TABLE inspection_logs ADD COLUMN IF NOT EXISTS checklist_type TEXT;
    ALTER TABLE inspection_logs ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();
  `);
}

async function ensureEquipmentDefectsSchema(dbPool) {
    await dbPool.query(`
    ALTER TABLE equipment_defects ADD COLUMN IF NOT EXISTS image_url TEXT;
    ALTER TABLE equipment_defects ADD COLUMN IF NOT EXISTS ai_analysis TEXT;
    ALTER TABLE equipment_defects ADD COLUMN IF NOT EXISTS corrective_action TEXT;
    ALTER TABLE equipment_defects ADD COLUMN IF NOT EXISTS target_date TEXT;
    ALTER TABLE equipment_defects ADD COLUMN IF NOT EXISTS corrective_action_attachment TEXT;
    ALTER TABLE equipment_defects ADD COLUMN IF NOT EXISTS corrective_action_attachment_name TEXT;
  `);
}

async function logNotificationAttempt(dbPool, { eventType, channel, recipientSummary, status, details }) {
    try {
        await dbPool.query(
            `INSERT INTO notification_logs (event_type, channel, recipient_summary, status, details)
             VALUES ($1, $2, $3, $4, $5);`,
            [eventType, channel, recipientSummary, status, details]
        );
    } catch (err) {
        console.error('Failed to record notification_logs entry:', err);
    }
}

export async function dispatchChecklistNotifications(
    dbPool,
    { eventType, subject, emailTitle, emailHtml, telegramText, contactId = null }
) {
    await ensureNotificationSchema(dbPool);

    let contactsRes;
    if (contactId) {
        contactsRes = await dbPool.query('SELECT * FROM notification_contacts WHERE id = $1 LIMIT 1;', [contactId]);
    } else if (eventType === 'defect_logged') {
        contactsRes = await dbPool.query(
            'SELECT * FROM notification_contacts WHERE is_active = TRUE AND alert_on_defect = TRUE;'
        );
    } else if (eventType === 'weekly_report') {
        contactsRes = await dbPool.query(
            'SELECT * FROM notification_contacts WHERE is_active = TRUE AND alert_on_weekly = TRUE;'
        );
    } else {
        contactsRes = await dbPool.query('SELECT * FROM notification_contacts WHERE is_active = TRUE;');
    }

    const contacts = contactsRes.rows;
    const emailRecipients = [
        ...new Set(
            contacts
                .filter((c) => c.notify_email && c.email && c.email.trim() !== '')
                .map((c) => c.email.trim())
        ),
    ];

    const telegramTargetsMap = new Map();
    contacts.forEach((c) => {
        if (c.notify_telegram && c.telegram_chat_id && c.telegram_chat_id.trim() !== '') {
            const normalized = normalizeTelegramChatId(c.telegram_chat_id);
            if (normalized && !telegramTargetsMap.has(normalized)) {
                telegramTargetsMap.set(normalized, `${c.full_name} (${normalized})`);
            }
        }
    });
    const defaultChatId = process.env.TELEGRAM_DEFAULT_CHAT_ID?.trim();
    if (defaultChatId && !contactId && telegramTargetsMap.size === 0) {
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
    let emailSummary;
    if (emailRecipients.length === 0) {
        emailSummary = { status: 'skipped', count: 0, error: 'No active contacts subscribed to email alerts.' };
        await logNotificationAttempt(dbPool, {
            eventType,
            channel: 'email',
            recipientSummary: '0 recipients',
            status: 'skipped',
            details: emailSummary.error,
        });
    } else {
        const emailRes = await sendEmailNotification({
            to: emailRecipients,
            subject,
            title: emailTitle,
            bodyHtml: emailHtml,
        });
        if (emailRes.ok) {
            emailSummary = { status: 'sent', count: emailRecipients.length };
            await logNotificationAttempt(dbPool, {
                eventType,
                channel: 'email',
                recipientSummary: emailRecipients.join(', '),
                status: 'sent',
                details: `Delivered to ${emailRecipients.length} email recipient(s).`,
            });
        } else if (emailRes.skipped) {
            emailSummary = { status: 'skipped', count: 0, error: emailRes.error };
            await logNotificationAttempt(dbPool, {
                eventType,
                channel: 'email',
                recipientSummary: emailRecipients.join(', '),
                status: 'skipped',
                details: emailRes.error || 'Email transport not configured.',
            });
        } else {
            emailSummary = { status: 'failed', count: 0, error: emailRes.error };
            await logNotificationAttempt(dbPool, {
                eventType,
                channel: 'email',
                recipientSummary: emailRecipients.join(', '),
                status: 'failed',
                details: emailRes.error || 'Email delivery failed.',
            });
        }
    }

    // Telegram dispatch via Bot API
    let telegramSummary;
    if (telegramTargets.length === 0) {
        telegramSummary = {
            status: 'skipped',
            sentCount: 0,
            failedCount: 0,
            errors: ['No active contacts with a Telegram Chat ID subscribed.'],
        };
        await logNotificationAttempt(dbPool, {
            eventType,
            channel: 'telegram',
            recipientSummary: '0 recipients',
            status: 'skipped',
            details: 'No active contacts with a Telegram Chat ID subscribed.',
        });
    } else {
        let sentCount = 0;
        let skippedConfig = false;
        const errors = [];
        const recipientLabels = [];

        for (const target of telegramTargets) {
            recipientLabels.push(target.label);
            const tgRes = await sendTelegramMessage({
                chatId: target.chatId,
                textBody: telegramText,
            });
            if (tgRes.ok) {
                sentCount += 1;
            } else {
                if (tgRes.skipped) skippedConfig = true;
                if (tgRes.error) errors.push(`${target.label}: ${tgRes.error}`);
            }
        }

        const failedCount = telegramTargets.length - sentCount;
        const status =
            sentCount === telegramTargets.length
                ? 'sent'
                : sentCount > 0
                  ? 'partial'
                  : skippedConfig
                    ? 'skipped'
                    : 'failed';

        telegramSummary = { status, sentCount, failedCount, errors };
        await logNotificationAttempt(dbPool, {
            eventType,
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

export async function notifyDefectLogged(dbPool, defect) {
    let aiRisk = '';
    let aiRecommended = '';
    if (defect.ai_analysis) {
        try {
            const parsed =
                typeof defect.ai_analysis === 'string' ? JSON.parse(defect.ai_analysis) : defect.ai_analysis;
            if (parsed && typeof parsed === 'object') {
                aiRisk = parsed.safety_risk || '';
                aiRecommended = parsed.recommended_action || '';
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
        defect.corrective_action
            ? `Action: ${defect.corrective_action}`
            : aiRecommended
              ? `Suggested Action: ${aiRecommended}`
              : '',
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

async function buildWeeklyChecklistSummary(dbPool) {
    await ensureInspectionLogsSchema(dbPool);
    await ensureEquipmentDefectsSchema(dbPool);

    const categoriesRes = await dbPool.query(
        `SELECT id, category_slug, title, status
         FROM checklist_categories
         WHERE LOWER(COALESCE(status, 'Active')) = 'active'
         ORDER BY display_order ASC, id ASC;`
    );

    const logsRes = await dbPool.query(
        `SELECT id, TO_CHAR(NULLIF(log_date::text, '')::date, 'YYYY-MM-DD') AS log_date, checklist_type, results_data, created_at
         FROM inspection_logs
         WHERE created_at >= NOW() - INTERVAL '7 days'
            OR NULLIF(log_date::text, '')::date >= (CURRENT_DATE - INTERVAL '7 days')::date
         ORDER BY id DESC;`
    );

    const itemCategoriesRes = await dbPool.query(`SELECT id, LOWER(category) AS category FROM checklist_items;`);
    const itemIdToCategory = new Map();
    itemCategoriesRes.rows.forEach((row) => {
        itemIdToCategory.set(String(row.id), row.category);
    });

    const defectsCountRes = await dbPool.query(
        `SELECT COUNT(*)::text AS count
         FROM equipment_defects
         WHERE created_at >= NOW() - INTERVAL '7 days';`
    );

    const activeSuites = categoriesRes.rows;
    const countsBySlug = new Map();
    const lastDateBySlug = new Map();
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

function dbUnavailable(res) {
    return res.status(503).json({
        success: false,
        error: 'Database is not configured. Please set DATABASE_URL in your environment variables.',
    });
}

function parseBody(req) {
    if (!req.body) return {};
    if (typeof req.body === 'string') {
        try {
            return JSON.parse(req.body);
        } catch {
            return {};
        }
    }
    return req.body;
}

export default async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    const query = req.query || {};
    const body = parseBody(req);
    const resource = String(query.resource || '').trim().toLowerCase();
    const idParam = query.id ?? body?.id;

    // ------------------------------------------------------------------
    // Telegram Chats Discovery (/api/telegram-chats)
    // ------------------------------------------------------------------
    if (resource === 'telegram-chats') {
        const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim();
        if (!botToken) {
            return res.status(200).json({
                success: false,
                skipped: true,
                error: 'TELEGRAM_BOT_TOKEN is not configured in Vercel Environment Variables.',
                chats: [],
            });
        }
        try {
            const [meRes, updatesRes] = await Promise.all([
                fetch(`https://api.telegram.org/bot${botToken}/getMe`),
                fetch(`https://api.telegram.org/bot${botToken}/getUpdates?limit=40`),
            ]);
            const meData = await meRes.json();
            const updatesData = await updatesRes.json();
            if (!updatesRes.ok || !updatesData?.ok) {
                return res.status(502).json({
                    success: false,
                    error: updatesData?.description || 'Failed to read Telegram bot updates.',
                    chats: [],
                });
            }

            const chatMap = new Map();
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
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Telegram lookup error';
            return res.status(500).json({ success: false, error: message, chats: [] });
        }
    }

    // ------------------------------------------------------------------
    // Notification Dispatch Logs (/api/notification-logs)
    // ------------------------------------------------------------------
    if (resource === 'logs') {
        const db = getPool();
        if (!db) return res.status(200).json({ success: true, logs: [] });
        try {
            await ensureNotificationSchema(db);
            const result = await db.query(
                'SELECT * FROM notification_logs ORDER BY created_at DESC, id DESC LIMIT 30;'
            );
            return res.status(200).json({ success: true, logs: result.rows });
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Database error';
            return res.status(500).json({ success: false, error: message });
        }
    }

    // ------------------------------------------------------------------
    // Test Alert (/api/notification-contacts/test)
    // ------------------------------------------------------------------
    if (resource === 'test') {
        if (req.method !== 'POST') {
            return res.status(405).json({ success: false, error: 'Method not allowed' });
        }
        const db = getPool();
        if (!db) return dbUnavailable(res);
        try {
            const contactId = body?.contactId ? Number(body.contactId) : null;
            const delivery = await dispatchChecklistNotifications(db, {
                eventType: 'test_notification',
                subject: 'Test Checklist Notification',
                emailTitle: 'Test Notification — Cathkin OHS Checklists',
                emailHtml: `<p>This is a test notification confirming your email alert channel is active for Cathkin Estates OHS checklists.</p>`,
                telegramText: `✅ Cathkin OHS Test Notification\nYour Telegram checklist alert channel is connected and active.`,
                contactId,
            });
            return res.status(200).json({ success: true, delivery });
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Test notification error';
            return res.status(500).json({ success: false, error: message });
        }
    }

    // ------------------------------------------------------------------
    // Weekly Checklist Report (/api/weekly-checklist-report)
    // ------------------------------------------------------------------
    if (resource === 'weekly-report') {
        const db = getPool();
        if (!db) {
            if (req.method === 'GET' && query.send !== 'true' && query.trigger !== 'cron') {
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
            const isCron = query.trigger === 'cron' || body?.trigger === 'cron';
            const shouldSend = req.method === 'POST' || query.send === 'true' || isCron;

            if (isCron && process.env.CRON_SECRET) {
                const authHeader = req.headers.authorization || '';
                const querySecret = typeof query.secret === 'string' ? query.secret : '';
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
          </tr>`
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
        } catch (err) {
            const message = err instanceof Error ? err.message : 'Weekly report error';
            return res.status(500).json({ success: false, error: message });
        }
    }

    // ------------------------------------------------------------------
    // Notification Contacts CRUD (/api/notification-contacts[/:id])
    // ------------------------------------------------------------------
    if (resource === 'contacts' || resource === '') {
        const db = getPool();

        if (req.method === 'GET') {
            const configStatus = {
                emailConfigured: Boolean(process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD),
                telegramConfigured: Boolean(process.env.TELEGRAM_BOT_TOKEN?.trim()),
            };
            if (!db) return res.status(200).json({ success: true, contacts: [], configStatus });
            try {
                await ensureNotificationSchema(db);
                const result = await db.query(
                    'SELECT * FROM notification_contacts ORDER BY full_name ASC, id ASC;'
                );
                return res.status(200).json({ success: true, contacts: result.rows, configStatus });
            } catch (err) {
                const message = err instanceof Error ? err.message : 'Database error';
                return res.status(500).json({ success: false, error: message });
            }
        }

        if (req.method === 'POST') {
            if (!db) return dbUnavailable(res);
            try {
                await ensureNotificationSchema(db);
                const fullName = typeof body?.full_name === 'string' ? body.full_name.trim() : '';
                const roleTitle = typeof body?.role_title === 'string' ? body.role_title.trim() : '';
                const email = typeof body?.email === 'string' ? body.email.trim() : '';
                const mobileNumber = typeof body?.mobile_number === 'string' ? body.mobile_number.trim() : '';
                const rawTelegram = typeof body?.telegram_chat_id === 'string' ? body.telegram_chat_id.trim() : '';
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
                        body?.notify_email !== false,
                        body?.notify_telegram !== false,
                        body?.alert_on_defect !== false,
                        body?.alert_on_weekly !== false,
                        body?.is_active !== false,
                    ]
                );
                return res.status(201).json({ success: true, contact: result.rows[0] });
            } catch (err) {
                const message = err instanceof Error ? err.message : 'Database error';
                return res.status(500).json({ success: false, error: message });
            }
        }

        if (req.method === 'PUT') {
            if (!db) return dbUnavailable(res);
            try {
                await ensureNotificationSchema(db);
                if (!idParam) {
                    return res.status(400).json({ success: false, error: 'Contact ID is required.' });
                }
                const fullName = typeof body?.full_name === 'string' ? body.full_name.trim() : '';
                const roleTitle = typeof body?.role_title === 'string' ? body.role_title.trim() : '';
                const email = typeof body?.email === 'string' ? body.email.trim() : '';
                const mobileNumber = typeof body?.mobile_number === 'string' ? body.mobile_number.trim() : '';
                const rawTelegram = typeof body?.telegram_chat_id === 'string' ? body.telegram_chat_id.trim() : '';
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
                        body?.notify_email !== false,
                        body?.notify_telegram !== false,
                        body?.alert_on_defect !== false,
                        body?.alert_on_weekly !== false,
                        body?.is_active !== false,
                        idParam,
                    ]
                );
                if (result.rowCount === 0) {
                    return res.status(404).json({ success: false, error: 'Notification contact not found.' });
                }
                return res.status(200).json({ success: true, contact: result.rows[0] });
            } catch (err) {
                const message = err instanceof Error ? err.message : 'Database error';
                return res.status(500).json({ success: false, error: message });
            }
        }

        if (req.method === 'DELETE') {
            if (!db) return dbUnavailable(res);
            try {
                await ensureNotificationSchema(db);
                if (!idParam) {
                    return res.status(400).json({ success: false, error: 'Contact ID is required.' });
                }
                const result = await db.query(
                    'DELETE FROM notification_contacts WHERE id = $1 RETURNING *;',
                    [idParam]
                );
                if (result.rowCount === 0) {
                    return res.status(404).json({ success: false, error: 'Notification contact not found.' });
                }
                return res.status(200).json({ success: true, deleted: result.rows[0] });
            } catch (err) {
                const message = err instanceof Error ? err.message : 'Database error';
                return res.status(500).json({ success: false, error: message });
            }
        }

        return res.status(405).json({ success: false, error: `Method ${req.method} Not Allowed` });
    }

    return res.status(404).json({ success: false, error: `Unknown notifications resource: ${resource}` });
}
