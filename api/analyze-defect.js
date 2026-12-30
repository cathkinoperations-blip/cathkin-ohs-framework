import { GoogleGenAI } from '@google/genai';

const ai = new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
});

export default async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Credentials', true);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    if (req.method !== 'POST') {
        return res.status(405).json({ success: false, error: 'Method Not Allowed' });
    }

    if (!process.env.GEMINI_API_KEY && !process.env.GOOGLE_API_KEY) {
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
                        defect_summary: { type: 'string' },
                        severity: { type: 'string', enum: ['Minor', 'Moderate', 'Critical'] },
                        safety_risk: { type: 'string' },
                        recommended_action: { type: 'string' },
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
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
}
