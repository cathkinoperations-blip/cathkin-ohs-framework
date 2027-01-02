import { Pool } from 'pg';
import { notifyDefectLogged } from './notifications.js';
import { notifyDefectLogged } from './notifications.js';

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

export default async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Credentials', true);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader(
        'Access-Control-Allow-Headers',
        'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version'
    );

    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    const action = req.query.action || req.body?.action;

    try {
        await pool.query(`
            ALTER TABLE equipment_defects ADD COLUMN IF NOT EXISTS image_url TEXT;
            ALTER TABLE equipment_defects ADD COLUMN IF NOT EXISTS ai_analysis TEXT;
            ALTER TABLE equipment_defects ADD COLUMN IF NOT EXISTS corrective_action TEXT;
            ALTER TABLE equipment_defects ADD COLUMN IF NOT EXISTS target_date TEXT;
            ALTER TABLE equipment_defects ADD COLUMN IF NOT EXISTS corrective_action_attachment TEXT;
            ALTER TABLE equipment_defects ADD COLUMN IF NOT EXISTS corrective_action_attachment_name TEXT;
        `);

        // 1. Fetch active open defects
        if (req.method === 'GET' && action === 'list') {
            const result = await pool.query(
                `SELECT * FROM equipment_defects WHERE status != 'Verified & Closed' AND status != 'Closed' ORDER BY created_at DESC;`
            );
            return res.status(200).json({ success: true, defects: result.rows });
        }

        // 2. Fetch historical closed defects
        if (req.method === 'GET' && action === 'history') {
            const result = await pool.query(
                `SELECT * FROM equipment_defects WHERE status = 'Closed' OR status = 'Verified & Closed' ORDER BY verified_at DESC;`
            );
            return res.status(200).json({ success: true, defects: result.rows });
        }

        // 3. Save a new equipment defect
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
                corrective_action_attachment_name
            } = req.body;

            if (!equipment_name || !defect_description) {
                return res.status(400).json({ success: false, error: 'Equipment name and defect description are required.' });
            }

            const serializedAi = ai_analysis === undefined || ai_analysis === null
                ? null
                : (typeof ai_analysis === 'string' ? ai_analysis : JSON.stringify(ai_analysis));

            const query = `
                INSERT INTO equipment_defects 
                (equipment_name, operator_name, defect_description, severity, status, verified_by, image_url, ai_analysis, corrective_action, target_date, corrective_action_attachment, corrective_action_attachment_name, created_at) 
                VALUES ($1, $2, $3, $4, 'Open', $5, $6, $7, $8, $9, $10, $11, NOW())
                RETURNING id;
            `;
            const values = [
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
                corrective_action_attachment_name || null
            ];

            const result = await pool.query(query, values);

            let notifications = null;
            try {
                notifications = await notifyDefectLogged(pool, {
                    equipment_name,
                    operator_name: operator_name || 'Unknown Operator',
                    defect_description,
                    severity: severity || 'Moderate',
                    corrective_action: corrective_action || null,
                    target_date: target_date || null,
                    ai_analysis
                });
            } catch (notifyErr) {
                console.error('Non-blocking defect alert dispatch error:', notifyErr);
            }

            return res.status(200).json({ 
                success: true, 
                message: 'Defect logged successfully with lifecycle tracking.',
                defectId: result.rows[0].id,
                notifications
            });
        }

        // 4. Update corrective action & proof on an open defect
        if (req.method === 'POST' && action === 'update-action') {
            const { id, corrective_action, corrective_action_attachment, corrective_action_attachment_name } = req.body;
            if (!id) {
                return res.status(400).json({ success: false, error: 'Defect ID is required' });
            }
            const result = await pool.query(
                `UPDATE equipment_defects
                 SET corrective_action = COALESCE($2, corrective_action),
                     corrective_action_attachment = $3,
                     corrective_action_attachment_name = $4
                 WHERE id = $1
                 RETURNING *;`,
                [id, corrective_action !== undefined ? corrective_action : null, corrective_action_attachment || null, corrective_action_attachment_name || null]
            );
            if (result.rowCount === 0) {
                return res.status(404).json({ success: false, error: 'Defect not found' });
            }
            return res.status(200).json({ success: true, defect: result.rows[0] });
        }

        // 5. Resolve/Close an equipment defect
        if (req.method === 'POST' && action === 'close') {
            const { id, corrective_action, corrective_action_attachment, corrective_action_attachment_name } = req.body;
            if (!id) {
                return res.status(400).json({ success: false, error: 'Defect ID is required' });
            }

            const query = `
                UPDATE equipment_defects 
                SET status = 'Closed',
                    verified_at = NOW(),
                    corrective_action = COALESCE($2, corrective_action),
                    corrective_action_attachment = COALESCE($3, corrective_action_attachment),
                    corrective_action_attachment_name = COALESCE($4, corrective_action_attachment_name)
                WHERE id = $1 
                RETURNING *;
            `;
            const result = await pool.query(query, [
                id,
                corrective_action || null,
                corrective_action_attachment || null,
                corrective_action_attachment_name || null
            ]);

            if (result.rowCount === 0) {
                return res.status(404).json({ success: false, error: 'Defect not found' });
            }

            return res.status(200).json({ success: true, defect: result.rows[0] });
        }

        return res.status(400).json({ success: false, error: 'Invalid or missing action parameter' });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
}