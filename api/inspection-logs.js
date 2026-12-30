import { neon } from '@neondatabase/serverless';

export default async function handler(req, res) {
    const sql = neon(process.env.DATABASE_URL);

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    const logId = req.query?.id;
    const action = req.query?.action;

    if (req.method === 'GET') {
        try {
            await sql`ALTER TABLE inspection_logs ADD COLUMN IF NOT EXISTS checklist_type TEXT;`;
            if (logId) {
                const rows = await sql`
                    SELECT id, log_date, hours_meter as hours, operator_name as operator,
                           manager_initials as manager, ppe_data as ppe,
                           results_data as results, defects_data as defects,
                           inspection_type, checklist_type, created_at
                    FROM inspection_logs
                    WHERE id = ${logId};
                `;
                if (rows.length === 0) {
                    return res.status(404).json({ error: 'Inspection log not found' });
                }
                return res.status(200).json(rows[0]);
            }
            const logs = await sql`
                SELECT id, log_date, hours_meter as hours, operator_name as operator, 
                       manager_initials as manager, ppe_data as ppe, 
                       results_data as results, defects_data as defects, 
                       inspection_type, checklist_type, created_at
                FROM inspection_logs 
                ORDER BY id DESC;
            `;
            return res.status(200).json(logs);
        } catch (error) {
            console.error('Database fetch error:', error);
            return res.status(500).json({ error: error.message });
        }
    }

    if (req.method === 'PATCH' && action === 'closeout' && logId) {
        try {
            const { manager_signoff } = req.body || {};
            const updated = await sql`
                UPDATE inspection_logs
                SET manager_initials = COALESCE(${manager_signoff || null}, manager_initials)
                WHERE id = ${logId}
                RETURNING id, log_date, hours_meter as hours, operator_name as operator, manager_initials as manager, inspection_type;
            `;
            if (updated.length === 0) {
                return res.status(404).json({ success: false, error: 'Inspection log not found' });
            }
            return res.status(200).json({ success: true, log: updated[0] });
        } catch (error) {
            console.error('Database closeout update error:', error);
            return res.status(500).json({ success: false, error: error.message });
        }
    }

    if (req.method === 'POST') {
        try {
            await sql`ALTER TABLE inspection_logs ADD COLUMN IF NOT EXISTS checklist_type TEXT;`;
            const { logDate, hours, operator, manager, ppe, results, defects, inspectionType, checklist_type } = req.body;
            const normalizedType = typeof checklist_type === 'string' && checklist_type.trim() ? checklist_type.trim().toLowerCase() : 'tractor';
            
            const newLog = await sql`
                INSERT INTO inspection_logs (log_date, hours_meter, operator_name, manager_initials, ppe_data, results_data, defects_data, inspection_type, checklist_type)
                VALUES (${logDate}, ${hours}, ${operator}, ${manager}, ${JSON.stringify(ppe)}, ${JSON.stringify(results)}, ${JSON.stringify(defects)}, ${inspectionType || 'Daily'}, ${normalizedType}) 
                RETURNING id, log_date, hours_meter as hours, operator_name as operator, manager_initials as manager, ppe_data as ppe, results_data as results, defects_data as defects, inspection_type, checklist_type;
            `;
            
            return res.status(201).json({ success: true, log: newLog[0] });
        } catch (error) {
            console.error('Database insert error:', error);
            return res.status(500).json({ error: error.message });
        }
    }

    res.setHeader('Allow', ['GET', 'POST', 'PATCH', 'OPTIONS']);
    return res.status(405).end(`Method ${req.method} Not Allowed`);
}