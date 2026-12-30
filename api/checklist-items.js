import { neon } from '@neondatabase/serverless';

export default async function handler(req, res) {
    const sql = neon(process.env.DATABASE_URL);

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    try {
        await sql`ALTER TABLE checklist_items ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE`;

        if (req.method === 'GET') {
            const { category, include_inactive } = req.query;
            const showAll = include_inactive === 'true';

            if (category) {
                const categories = category.split(',').map(c => c.trim().toLowerCase()).filter(Boolean);
                const items = showAll
                    ? await sql`
                        SELECT * FROM checklist_items
                        WHERE LOWER(category) = ANY(${categories})
                        ORDER BY COALESCE(display_order, id) ASC, id ASC
                    `
                    : await sql`
                        SELECT * FROM checklist_items
                        WHERE LOWER(category) = ANY(${categories})
                          AND (is_active IS TRUE OR is_active IS NULL)
                        ORDER BY COALESCE(display_order, id) ASC, id ASC
                    `;
                return res.status(200).json(items);
            } else {
                const items = showAll
                    ? await sql`SELECT * FROM checklist_items ORDER BY COALESCE(display_order, id) ASC, id ASC`
                    : await sql`
                        SELECT * FROM checklist_items
                        WHERE (is_active IS TRUE OR is_active IS NULL)
                        ORDER BY COALESCE(display_order, id) ASC, id ASC
                    `;
                return res.status(200).json(items);
            }
        }

        if (req.method === 'POST') {
            const normalizedCategory = String(req.body?.category || '').trim().toLowerCase();
            const component = String(req.body?.component || '').trim();
            const description = String(req.body?.description || '').trim();
            const frequency = String(req.body?.frequency || 'Daily').trim();
            const riskLevel = String(req.body?.risk_level || 'Med').trim();

            if (!normalizedCategory || !component || !description) {
                return res.status(400).json({ success: false, error: 'Category, component, and description are required.' });
            }

            const catLookup = await sql`
                SELECT id FROM checklist_categories WHERE LOWER(category_slug) = ${normalizedCategory} LIMIT 1
            `;
            const categoryId = catLookup[0]?.id ?? null;

            const maxOrderRes = await sql`
                SELECT COALESCE(MAX(display_order), 0) + 1 AS next_order
                FROM checklist_items
                WHERE LOWER(category) = ${normalizedCategory}
            `;
            const nextOrder = maxOrderRes[0]?.next_order ?? 1;

            await sql`
                SELECT setval(pg_get_serial_sequence('checklist_items', 'id'), COALESCE((SELECT MAX(id) FROM checklist_items), 0) + 1, false)
            `;

            const newItem = await sql`
                INSERT INTO checklist_items (category, component, description, frequency, risk_level, category_id, display_order, is_active)
                VALUES (${normalizedCategory}, ${component}, ${description}, ${frequency}, ${riskLevel}, ${categoryId}, ${nextOrder}, TRUE)
                RETURNING *;
            `;
            return res.status(201).json(newItem[0]);
        }

        if (req.method === 'PUT' || req.method === 'PATCH') {
            const idParam = req.query?.id ?? req.body?.id;
            const component = String(req.body?.component || '').trim();
            const description = String(req.body?.description || '').trim();
            const frequency = String(req.body?.frequency || 'Daily').trim();
            const riskLevel = String(req.body?.risk_level || 'Med').trim();

            if (idParam === undefined || idParam === null || String(idParam).trim() === '') {
                return res.status(400).json({ success: false, error: 'Checklist item ID is required.' });
            }
            if (!component || !description) {
                return res.status(400).json({ success: false, error: 'Component and description are required.' });
            }

            const updated = await sql`
                UPDATE checklist_items
                SET component = ${component}, description = ${description}, frequency = ${frequency}, risk_level = ${riskLevel}
                WHERE id = ${idParam}
                RETURNING *;
            `;
            if (updated.length === 0) {
                return res.status(404).json({ success: false, error: 'Checklist item not found.' });
            }
            return res.status(200).json({ success: true, item: updated[0] });
        }

        if (req.method === 'DELETE') {
            const idParam = req.query?.id ?? req.body?.id;
            if (idParam === undefined || idParam === null || String(idParam).trim() === '') {
                return res.status(400).json({ success: false, error: 'Checklist item ID is required.' });
            }
            const hidden = await sql`UPDATE checklist_items SET is_active = FALSE WHERE id = ${idParam} RETURNING *;`;
            if (hidden.length === 0) {
                return res.status(404).json({ success: false, error: 'Checklist item not found.' });
            }
            return res.status(200).json({ success: true, hidden: hidden[0], deleted: hidden[0] });
        }

        res.setHeader('Allow', ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
        return res.status(405).end(`Method ${req.method} Not Allowed`);
    } catch (error) {
        console.error('Database error:', error);
        return res.status(500).json({ success: false, error: error.message });
    }
}