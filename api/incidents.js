import { Pool } from 'pg';
import { GoogleGenAI } from '@google/genai';
import nodemailer from 'nodemailer';

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

// Configure Nodemailer Transporter using Vercel Environment Variables
const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
        user: process.env.GMAIL_USER,
        pass: process.env.GMAIL_APP_PASSWORD
    }
});

// Helper: Query active user emails dynamically from estate_users by assigned roles
async function getEmailsByRoles(roles = []) {
    if (!roles || roles.length === 0) return [];
    try {
        const query = `
            SELECT DISTINCT email 
            FROM estate_users 
            WHERE role = ANY($1::text[]) 
              AND is_active = true 
              AND email IS NOT NULL;
        `;
        const res = await pool.query(query, [roles]);
        return res.rows.map(r => r.email).filter(Boolean);
    } catch (err) {
        console.error('Error fetching role emails from estate_users:', err);
        return [];
    }
}

// Helper: Dispatch formatted HTML notifications
async function sendNotification({ to, subject, title, bodyHtml, attachments = [] }) {
    const recipientList = Array.isArray(to) ? [...new Set(to.filter(Boolean))] : [to];
    if (recipientList.length === 0) return;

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
            attachments
        });
    } catch (err) {
        console.error('Failed to send email notification:', err);
    }
}

function buildEvidenceEmailBlocks(rawUrl, prefix = 'evidence', label = 'Attached Evidence Photos') {
    if (!rawUrl || typeof rawUrl !== 'string') {
        return { attachments: [], galleryHtml: '', linksHtml: '' };
    }

    const parts = rawUrl.split(',').map(s => s.trim()).filter(Boolean);
    const items = [];

    // Rejoin base64 data URIs that contain a comma after the metadata header
    for (let i = 0; i < parts.length; i++) {
        if (parts[i].startsWith('data:') && parts[i + 1] && !parts[i + 1].startsWith('data:') && !parts[i + 1].startsWith('http')) {
            items.push(`${parts[i]},${parts[i + 1]}`);
            i++;
        } else {
            items.push(parts[i]);
        }
    }

    const attachments = [];
    const htmlBlocks = [];
    const linkItems = [];

    items.forEach((item, idx) => {
        if (item.startsWith('data:image/')) {
            const match = item.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
            if (match) {
                const mimeType = match[1];
                const base64Content = match[2];
                const ext = mimeType.split('/')[1]?.split('+')[0] || 'jpg';
                const cid = `${prefix}_${idx}_${Date.now()}@cathkin`;

                attachments.push({
                    filename: `${prefix}_${idx + 1}.${ext}`,
                    content: Buffer.from(base64Content, 'base64'),
                    contentType: mimeType,
                    cid
                });

                htmlBlocks.push(`
                    <div style="margin-bottom: 12px;">
                        <div style="font-size: 12px; color: #4a5568; margin-bottom: 4px;">Photo ${idx + 1}</div>
                        <img src="cid:${cid}" alt="Incident Photo ${idx + 1}" style="max-width: 100%; height: auto; border-radius: 4px; border: 1px solid #e2e8f0;" />
                    </div>
                `);

                linkItems.push(`<li>Photo ${idx + 1}: Embedded image attachment (no external URL)</li>`);
            }
        } else if (item.startsWith('http://') || item.startsWith('https://')) {
            htmlBlocks.push(`
                <div style="margin-bottom: 12px;">
                    <div style="font-size: 12px; color: #4a5568; margin-bottom: 4px;">Photo ${idx + 1}</div>
                    <img src="${item}" alt="Incident Photo ${idx + 1}" style="max-width: 100%; height: auto; border-radius: 4px; border: 1px solid #e2e8f0;" />
                </div>
            `);

            linkItems.push(`<li>Photo ${idx + 1}: <a href="${item}" target="_blank" rel="noopener noreferrer" style="color: #2b6cb0;">${item}</a></li>`);
        }
    });

    const galleryHtml = htmlBlocks.length > 0
        ? `<div style="margin-top: 16px; padding-top: 12px; border-top: 1px solid #e2e8f0;">
               <strong style="display: block; margin-bottom: 8px;">${label}:</strong>
               ${htmlBlocks.join('')}
           </div>`
        : '';

    const linksHtml = linkItems.length > 0
        ? `<div style="margin-top: 12px; padding: 10px 12px; background: #f7fafc; border: 1px solid #e2e8f0; border-radius: 4px;">
               <strong style="display: block; margin-bottom: 6px; font-size: 13px;">${label} — URLs &amp; Links:</strong>
               <ul style="margin: 0; padding-left: 18px; font-size: 12px; color: #2d3748;">
                   ${linkItems.join('')}
               </ul>
           </div>`
        : '';

    return { attachments, galleryHtml, linksHtml };
}

function getIncidentDetailUrl(incidentId) {
    const baseUrl = (process.env.APP_BASE_URL || 'https://cathkin-ohs-framework.vercel.app').replace(/\/+$/, '');
    return `${baseUrl}/03_sub_gar_annexure_1_detail.html?id=${encodeURIComponent(incidentId)}`;
}

function buildIncidentLinkHtml(incidentId, label = 'View Full Incident Record') {
    const url = getIncidentDetailUrl(incidentId);
    return `
        <div style="margin: 16px 0;">
            <a href="${url}" target="_blank" rel="noopener noreferrer" style="display: inline-block; background: #2b6cb0; color: #ffffff; text-decoration: none; padding: 10px 16px; border-radius: 5px; font-weight: bold; font-size: 13px;">
                ${label} (#${incidentId})
            </a>
            <div style="margin-top: 6px; font-size: 12px; color: #4a5568;">
                Direct link: <a href="${url}" target="_blank" rel="noopener noreferrer" style="color: #2b6cb0;">${url}</a>
            </div>
        </div>
    `;
}

// Helper: Resilient Gemini generation across multiple model tiers & capacity pools
async function generateContentWithFallback(ai, { models, contents, config }, retriesPerModel = 1) {
    const modelList = [...new Set((models || []).filter(Boolean))];

    for (let mIdx = 0; mIdx < modelList.length; mIdx++) {
        const model = modelList[mIdx];

        for (let attempt = 0; attempt <= retriesPerModel; attempt++) {
            try {
                return await ai.models.generateContent({ model, contents, config });
            } catch (err) {
                const errMessage = String(err?.message || '');
                const isTransientOrUnavailable =
                    err?.status === 503 ||
                    err?.status === 429 ||
                    err?.status === 404 ||
                    errMessage.includes('503') ||
                    errMessage.includes('429') ||
                    errMessage.includes('404') ||
                    errMessage.includes('UNAVAILABLE') ||
                    errMessage.includes('high demand') ||
                    errMessage.includes('not found');

                if (!isTransientOrUnavailable) {
                    throw err;
                }

                const isNotFound = err?.status === 404 || errMessage.includes('404') || errMessage.includes('not found');
                if (isNotFound || attempt === retriesPerModel) {
                    console.warn(`Model ${model} unavailable (${err?.status || 'transient'}). Switching to next fallback model...`);
                    break;
                }

                const delayMs = 700 + Math.floor(Math.random() * 400);
                await new Promise(resolve => setTimeout(resolve, delayMs));
            }
        }
    }

    throw new Error('All AI verification models are currently experiencing high demand. Please try again in a few moments.');
}

export default async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Credentials', true);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') return res.status(200).end();

    const action = req.query.action || req.body.action;

    try {
        // Initialize Gemini AI Client
        const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
        const ai = apiKey ? new GoogleGenAI({ apiKey }) : null;

        // Action: List Open Incidents
        if (req.method === 'GET' && action === 'list') {
            const result = await pool.query(`SELECT * FROM incident_register WHERE status != 'Closed' ORDER BY incident_date DESC;`);
            return res.status(200).json({ success: true, incidents: result.rows });
        }
        
        // Action: List Closed Incidents
        if (req.method === 'GET' && action === 'history') {
            const result = await pool.query(`SELECT * FROM incident_register WHERE status = 'Closed' ORDER BY verified_at DESC;`);
            return res.status(200).json({ success: true, incidents: result.rows });
        }

        // Action: Get Single Incident by ID
        if (req.method === 'GET' && action === 'get') {
            const id = Number(req.query.id);
            if (!Number.isInteger(id) || id <= 0) {
                return res.status(400).json({ success: false, error: 'Valid incident id is required' });
            }

            const result = await pool.query(`SELECT * FROM incident_register WHERE id = $1;`, [id]);
            if (result.rowCount === 0) {
                return res.status(404).json({ success: false, error: 'Incident not found' });
            }

            return res.status(200).json({ success: true, incident: result.rows[0] });
        }

        // Action: AI Intake Analysis from Multiple Photos (up to 5)
        if (req.method === 'POST' && action === 'analyze-intake') {
            if (!ai) {
                return res.status(500).json({ success: false, error: "GEMINI_API_KEY is missing from Environment Variables." });
            }
            const { images, comments } = req.body;

            const imageParts = (images || []).map(img => {
                let base64Data = img.imageBase64;
                if (base64Data.includes(',')) {
                    base64Data = base64Data.split(',')[1];
                }
                return {
                    inlineData: {
                        data: base64Data,
                        mimeType: img.mimeType || 'image/jpeg'
                    }
                };
            });

            const trimmedComments = typeof comments === 'string' ? comments.trim() : '';
            const commentsInstruction = trimmedComments
                ? `\n\nOptional reporter context/comments (use to clarify location, equipment, or context while verifying against visual evidence): "${trimmedComments}"`
                : '';

            const response = await generateContentWithFallback(ai, {
                models: [
                    'gemini-3.5-flash-lite',
                    'gemini-4-hydrogen',
                    'gemini-3.8-flash',
                    'gemini-3.6-flash',
                    'gemini-3.5-flash'
                ],
                contents: [
                    ...imageParts,
                    {
                        text: `Analyze these incident or hazard photos (up to 5 provided) for an OHS estate register. Synthesize the visual evidence and return strict JSON with keys: "incident_type" (choose strictly from: Injury, Occupational Illness, Property Damage, Near-Miss), "location" (suggest estate area if visible, else general), "description" (detailed professional safety description covering all visual angles provided), "severity" (choose strictly from: Minor, Moderate, Severe, Reportable (Section 24)), "corrective_action" (suggested CAPA), "responsible_person" (suggest role like Estate Manager or Maintenance Lead).${commentsInstruction}`
                    }
                ],
                config: { responseMimeType: 'application/json' }
            });

            const parsed = JSON.parse(response.text);
            const analysisObj = Array.isArray(parsed) ? parsed[0] : parsed;

            return res.status(200).json({ success: true, analysis: analysisObj });
        }

        // Action: AI Close-Out Verification Assessment from Multiple Photos (up to 5)
        if (req.method === 'POST' && action === 'analyze-close') {
            if (!ai) {
                return res.status(500).json({ success: false, error: "GEMINI_API_KEY is missing from Environment Variables." });
            }
            const { images, description, corrective_action, remediation_notes } = req.body;

            const imageParts = (images || []).map(img => {
                let base64Data = img.imageBase64;
                if (base64Data.includes(',')) {
                    base64Data = base64Data.split(',')[1];
                }
                return {
                    inlineData: {
                        data: base64Data,
                        mimeType: img.mimeType || 'image/jpeg'
                    }
                };
            });

            const trimmedNotes = typeof remediation_notes === 'string' ? remediation_notes.trim() : '';
            const notesInstruction = trimmedNotes
                ? `\nManager Remediation Notes (evaluate and verify alongside the visual evidence): "${trimmedNotes}"`
                : '';

            const response = await generateContentWithFallback(ai, {
                models: [
                    'gemini-4-hydrogen',
                    'gemini-3.8-flash',
                    'gemini-3.5-flash',
                    'gemini-3.6-flash',
                    'gemini-3.5-flash-lite'
                ],
                contents: [
                    ...imageParts,
                    {
                        text: `You are an OHS compliance auditor. Evaluate these remediation/close-out photos against the original incident description: "${description}" and planned corrective action: "${corrective_action}".${notesInstruction}
                        Return strict JSON with keys: 
                        "satisfactory" (boolean true or false), 
                        "assessment_notes" (detailed justification explaining why the fix is satisfactory or what deficiencies remain across the provided images and remediation notes).`
                    }
                ],
                config: { responseMimeType: 'application/json' }
            });

            return res.status(200).json({ success: true, evaluation: JSON.parse(response.text) });
        }

        // Action: Check Nearing & Overdue Deadlines (Vercel Cron Trigger)
        if (action === 'check-deadlines') {
            let nearingCount = 0;
            let overdueCount = 0;

            // 1. Check for incidents nearing deadline (Exactly 3 days remaining)
            const nearingRes = await pool.query(`
                SELECT * FROM incident_register 
                WHERE status = 'Open' 
                AND expected_close_date = CURRENT_DATE + INTERVAL '3 days';
            `);

            if (nearingRes.rowCount > 0) {
                const nearingRoles = await getEmailsByRoles(['Admin', 'Manager', 'Tester']);
                for (const inc of nearingRes.rows) {
                    const recipients = [...new Set([...nearingRoles])].filter(Boolean);
                    if (recipients.length > 0) {
                        const { attachments, galleryHtml, linksHtml } = buildEvidenceEmailBlocks(
                            inc.incident_image_url,
                            `incident_${inc.id}_nearing`,
                            'Initial Incident Evidence'
                        );

                        await sendNotification({
                            to: recipients,
                            subject: `Reminder: Incident #${inc.id} Nearing Deadline`,
                            title: '⏳ CAPA Deadline Approaching',
                            bodyHtml: `
                                <p>Incident <strong>#${inc.id}</strong> (${inc.incident_type} at <strong>${inc.location}</strong>) is scheduled for completion on <strong>${inc.expected_close_date}</strong> (3 days remaining).</p>
                                <p><strong>Assigned Responsible Person:</strong> ${inc.responsible_person || 'Unassigned'}</p>
                                <p><strong>Planned Action:</strong> ${inc.corrective_action || 'None recorded'}</p>
                                ${buildIncidentLinkHtml(inc.id, 'Open Incident Record')}
                                ${linksHtml}
                                ${galleryHtml}
                            `,
                            attachments
                        });
                        nearingCount++;
                    }
                }
            }

            // 2. Check for overdue incidents (Passed completion date)
            const overdueRes = await pool.query(`
                SELECT * FROM incident_register 
                WHERE status = 'Open' 
                AND expected_close_date < CURRENT_DATE;
            `);

            if (overdueRes.rowCount > 0) {
                const overdueRoles = await getEmailsByRoles(['Admin', 'Manager', 'HSE', 'Board', 'Tester']);
                for (const inc of overdueRes.rows) {
                    const recipients = [...new Set([inc.reporter_email, ...overdueRoles])].filter(Boolean);
                    if (recipients.length > 0) {
                        const { attachments, galleryHtml, linksHtml } = buildEvidenceEmailBlocks(
                            inc.incident_image_url,
                            `incident_${inc.id}_overdue`,
                            'Initial Incident Evidence'
                        );

                        await sendNotification({
                            to: recipients,
                            subject: `OVERDUE ESCALATION: Incident #${inc.id}`,
                            title: '⚠️ Overdue Remediation Escalation',
                            bodyHtml: `
                                <p>Incident <strong>#${inc.id}</strong> at <strong>${inc.location}</strong> has passed its scheduled close-out date of <strong>${inc.expected_close_date}</strong>.</p>
                                <p><strong>Type / Severity:</strong> ${inc.incident_type} | ${inc.severity}</p>
                                <p><strong>Assigned Responsible Person:</strong> ${inc.responsible_person || 'Unassigned'}</p>
                                <p><strong>Description:</strong> ${inc.description}</p>
                                ${buildIncidentLinkHtml(inc.id, 'Review Overdue Incident')}
                                ${linksHtml}
                                ${galleryHtml}
                            `,
                            attachments
                        });
                        overdueCount++;
                    }
                }
            }

            return res.status(200).json({ 
                success: true, 
                nearingNotified: nearingCount, 
                overdueNotified: overdueCount 
            });
        }

        // Action: Create Incident
        if (req.method === 'POST' && action === 'create') {
            const { 
                incident_date, expected_close_date, reported_by, reporter_email, 
                incident_type, location, description, severity, corrective_action, 
                responsible_person, incident_image_url,  
            } = req.body;

            const query = `
                INSERT INTO incident_register (
                    incident_date, expected_close_date, reported_by, reporter_email, 
                    incident_type, location, description, severity, corrective_action, 
                    responsible_person, status, incident_image_url
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'Open', $11) RETURNING *;
            `;

            const result = await pool.query(query, [
                incident_date, expected_close_date, reported_by, reporter_email, 
                incident_type, location, description, severity, corrective_action, 
                responsible_person, incident_image_url
            ]);

            const newInc = result.rows[0];

            // Recipients: Reporter + Admin, Manager, HSE, Board, Tester roles
            const roleEmails = await getEmailsByRoles(['Admin', 'Manager', 'HSE', 'Board', 'Tester']);
            const recipients = [...new Set([reporter_email, ...roleEmails])].filter(Boolean);
            const { attachments, galleryHtml, linksHtml } = buildEvidenceEmailBlocks(
                incident_image_url,
                `incident_${newInc.id}`,
                'Attached Evidence Photos'
            );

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
                    ${buildIncidentLinkHtml(newInc.id, 'View Logged Incident')}
                    ${linksHtml}
                    ${galleryHtml}
                `,
                attachments
            });
            return res.status(200).json({ success: true, incident: newInc });
        }

        // Action: Update Existing Incident
        if (req.method === 'POST' && action === 'update') {
            const {
                id,
                incident_type,
                severity,
                location,
                expected_close_date,
                responsible_person,
                description,
                corrective_action,
                remediation_notes
            } = req.body;
        
            const incidentId = Number(id);
            if (!Number.isInteger(incidentId) || incidentId <= 0) {
                return res.status(400).json({ success: false, error: 'Valid incident id is required' });
            }
        
            const query = `
                UPDATE incident_register
                SET
                    incident_type = COALESCE($2, incident_type),
                    severity = COALESCE($3, severity),
                    location = COALESCE($4, location),
                    expected_close_date = COALESCE($5, expected_close_date),
                    responsible_person = COALESCE($6, responsible_person),
                    description = COALESCE($7, description),
                    corrective_action = COALESCE($8, corrective_action),
                    remediation_notes = COALESCE($9, remediation_notes)
                WHERE id = $1
                RETURNING *;
            `;
        
            const result = await pool.query(query, [
                incidentId,
                incident_type,
                severity,
                location,
                expected_close_date,
                responsible_person,
                description,
                corrective_action,
                remediation_notes
            ]);
        
            if (result.rowCount === 0) {
                return res.status(404).json({ success: false, error: 'Incident not found' });
            }
        
            return res.status(200).json({ success: true, incident: result.rows[0] });
        }

        // Action: Run / Return AI Analysis for an Existing Incident
        if (req.method === 'POST' && action === 'run-ai-analysis') {
            if (!ai) {
                return res.status(500).json({ success: false, error: "GEMINI_API_KEY is missing from Environment Variables." });
            }
        
            const { id } = req.body;
            const incidentId = Number(id);
            if (!Number.isInteger(incidentId) || incidentId <= 0) {
                return res.status(400).json({ success: false, error: 'Valid incident id is required' });
            }
        
            const existing = await pool.query('SELECT * FROM incident_register WHERE id = $1;', [incidentId]);
            if (existing.rowCount === 0) {
                return res.status(404).json({ success: false, error: 'Incident not found' });
            }
        
            const inc = existing.rows[0];
            const rawSources = [inc.close_image_url, inc.incident_image_url]
                .filter(Boolean)
                .flatMap(str => String(str).split(',').map(s => s.trim()).filter(Boolean))
                .slice(0, 5);
        
            const imageParts = [];
            for (const src of rawSources) {
                try {
                    if (src.startsWith('data:')) {
                        const match = src.match(/^data:([^;]+);base64,(.+)$/);
                        if (match) {
                            imageParts.push({
                                inlineData: {
                                    data: match[2],
                                    mimeType: match[1] || 'image/jpeg'
                                }
                            });
                        }
                    } else if (/^https?:\/\//i.test(src)) {
                        const imgRes = await fetch(src);
                        if (imgRes.ok) {
                            const mimeType = (imgRes.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
                            if (mimeType.startsWith('image/')) {
                                const arrayBuf = await imgRes.arrayBuffer();
                                const base64Data = Buffer.from(arrayBuf).toString('base64');
                                imageParts.push({
                                    inlineData: {
                                        data: base64Data,
                                        mimeType
                                    }
                                });
                            }
                        }
                    }
                } catch (imgErr) {
                    console.warn('Could not load stored evidence image for AI analysis:', src, imgErr);
                }
            }

            const existingNotes = typeof inc.remediation_notes === 'string' ? inc.remediation_notes.trim() : '';
            const notesContext = existingNotes
                ? ` Manager Remediation Notes: "${existingNotes}".`
                : '';
        
            const promptText = `You are an OHS compliance auditor. Evaluate this incident and its available evidence/remediation photos against the original incident description: "${inc.description || ''}" and planned corrective action: "${inc.corrective_action || ''}".${notesContext} Return strict JSON with keys: "satisfactory" (boolean true or false), "assessment_notes" (detailed justification explaining whether the incident/remediation is satisfactory or what deficiencies remain across the provided information and images).`;
        
            const response = await generateContentWithFallback(ai, {
                models: [
                    'gemini-4-hydrogen',
                    'gemini-3.8-flash',
                    'gemini-3.5-flash',
                    'gemini-3.6-flash',
                    'gemini-3.5-flash-lite'
                ],
                contents: [
                    ...imageParts,
                    { text: promptText }
                ],
                config: { responseMimeType: 'application/json' }
            });
        
            const parsedEvaluation = JSON.parse(response.text);
        
            const updated = await pool.query(
                `UPDATE incident_register
                 SET ai_close_assessment = $2
                 WHERE id = $1
                 RETURNING *;`,
                [incidentId, JSON.stringify(parsedEvaluation)]
            );
        
            return res.status(200).json({
                success: true,
                evaluation: parsedEvaluation,
                ai_close_assessment: parsedEvaluation,
                incident: updated.rows[0]
            });
        }

        // Action: Close Incident
        if (req.method === 'POST' && action === 'close') {
            const { id, close_image_url, ai_close_assessment, verified_by, remediation_notes } = req.body;
            const cleanedNotes = typeof remediation_notes === 'string' ? remediation_notes.trim() : null;
            
            const result = await pool.query(
                `UPDATE incident_register 
                 SET status = 'Closed', 
                     verified_at = NOW(), 
                     close_image_url = $2, 
                     ai_close_assessment = $3,
                     remediation_notes = $4
                 WHERE id = $1 
                 RETURNING *;`, 
                [id, close_image_url, ai_close_assessment, cleanedNotes || null]
            );

            const closedInc = result.rows[0];

            // Extract and format AI findings for email body
            let aiFindingsText = 'No detailed AI notes provided.';
            let aiStatusBadge = '';

            if (ai_close_assessment) {
                try {
                    const parsedAi = typeof ai_close_assessment === 'string' 
                        ? JSON.parse(ai_close_assessment) 
                        : ai_close_assessment;

                    aiFindingsText = parsedAi.assessment_notes || aiFindingsText;
                    aiStatusBadge = parsedAi.satisfactory 
                        ? '<span style="background: #c6f6d5; color: #22543d; padding: 3px 8px; border-radius: 4px; font-weight: bold; font-size: 12px; display: inline-block; margin-bottom: 6px;">✅ Verification Approved</span>'
                        : '<span style="background: #fed7d7; color: #742a2a; padding: 3px 8px; border-radius: 4px; font-weight: bold; font-size: 12px; display: inline-block; margin-bottom: 6px;">⚠️ Deficiencies Flagged</span>';
                } catch (e) {
                    aiFindingsText = ai_close_assessment;
                }
            }

            const managerNotesHtml = closedInc.remediation_notes
                ? `<div style="background: #edf2f7; border-left: 4px solid #38a169; padding: 12px; margin: 16px 0; border-radius: 4px;">
                       <strong style="color: #276749; display: block; margin-bottom: 4px;">📝 Manager Remediation Notes:</strong>
                       <p style="margin: 0; font-size: 13px; color: #2d3748;">${closedInc.remediation_notes}</p>
                   </div>`
                : '';

            // Recipients: Reporter + HSE, Board, Tester roles
            const roleEmails = await getEmailsByRoles(['HSE', 'Board', 'Tester']);
            const recipients = [...new Set([closedInc.reporter_email, ...roleEmails])].filter(Boolean);

            const closeEvidence = buildEvidenceEmailBlocks(
                closedInc.close_image_url,
                `incident_${closedInc.id}_close`,
                'Close-Out / Remediation Evidence'
            );
            const initialEvidence = buildEvidenceEmailBlocks(
                closedInc.incident_image_url,
                `incident_${closedInc.id}_initial`,
                'Initial Incident Evidence'
            );

            const closeAttachments = [
                ...closeEvidence.attachments,
                ...initialEvidence.attachments
            ];

            await sendNotification({
                to: recipients,
                subject: `Incident Verified & Closed: Ref #${closedInc.id}`,
                title: '✅ Incident Remediation Verified & Closed',
                bodyHtml: `
                    <p>The following incident record has been officially verified and closed.</p>
                    <p><strong>Incident Ref:</strong> #${closedInc.id}</p>
                    <p><strong>Location:</strong> ${closedInc.location}</p>
                    <p><strong>Verified By:</strong> ${verified_by || 'Estate Management'}</p>
                    
                    ${managerNotesHtml}

                    <div style="background: #f7fafc; border-left: 4px solid #2b6cb0; padding: 12px; margin: 16px 0; border-radius: 4px;">
                        <strong style="color: #2b6cb0; display: block; margin-bottom: 6px;">🤖 AI Close-Out Verification Findings:</strong>
                        <div>${aiStatusBadge}</div>
                        <p style="margin: 0; font-size: 13px; color: #2d3748;">${aiFindingsText}</p>
                    </div>

                    <p><strong>Description:</strong> ${closedInc.description}</p>
                    ${buildIncidentLinkHtml(closedInc.id, 'View Closed Incident Record')}
                    ${closeEvidence.linksHtml}
                    ${initialEvidence.linksHtml}
                    ${closeEvidence.galleryHtml}
                    ${initialEvidence.galleryHtml}
                `,
                attachments: closeAttachments
            });
            return res.status(200).json({ success: true, incident: closedInc });
        }

        return res.status(400).json({ success: false, error: 'Invalid action parameter' });
    } catch (err) {
        console.error('API Error Details:', err);
        return res.status(500).json({ success: false, error: err.message });
    }
}
