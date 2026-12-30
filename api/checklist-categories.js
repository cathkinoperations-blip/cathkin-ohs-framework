import { Pool } from '@neondatabase/serverless';

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

export default async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    try {
        if (req.method === 'GET') {
            const query = 'SELECT * FROM checklist_categories ORDER BY display_order ASC, id ASC';
            const result = await pool.query(query);
            return res.status(200).json(result.rows);
        }

        if (req.method === 'POST') {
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

            const result = await pool.query(
                `INSERT INTO checklist_categories (title, category_slug, description, status, border_color, display_order)
                 VALUES ($1, $2, $3, $4, $5, COALESCE($6, (SELECT COALESCE(MAX(display_order), 0) + 1 FROM checklist_categories)))
                 RETURNING *;`,
                [title, categorySlug, description, status, borderColor, parsedOrder]
            );
            return res.status(201).json({ success: true, category: result.rows[0] });
        }

        if (req.method === 'DELETE') {
            const idParam = req.query?.id ?? req.body?.id;
            const slugParam = req.query?.slug ?? req.body?.category_slug;

            if (idParam !== undefined && idParam !== null && String(idParam).trim() !== '') {
                const result = await pool.query('DELETE FROM checklist_categories WHERE id = $1 RETURNING *;', [idParam]);
                if (result.rowCount === 0) {
                    return res.status(404).json({ success: false, error: 'Inspection suite not found.' });
                }
                return res.status(200).json({ success: true, deleted: result.rows[0] });
            }

            if (typeof slugParam === 'string' && slugParam.trim() !== '') {
                const result = await pool.query('DELETE FROM checklist_categories WHERE category_slug = $1 RETURNING *;', [slugParam.trim()]);
                if (result.rowCount === 0) {
                    return res.status(404).json({ success: false, error: 'Inspection suite not found.' });
                }
                return res.status(200).json({ success: true, deleted: result.rows[0] });
            }

            return res.status(400).json({ success: false, error: 'Suite ID or category_slug is required.' });
        }

        return res.status(405).json({ error: 'Method not allowed' });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
}
