import { neon } from '@neondatabase/serverless';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import nodemailer from 'nodemailer';

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const {
      appointing_authority,
      appointee_name,
      appointee_position,
      effective_date,
      reporting_to,
      employer_signature_base64,
      employer_full_name,
      employer_designation,
      employer_signed_date,
      employer_email,
      appointee_signature_base64,
      appointee_full_name,
      appointee_designation,
      appointee_signed_date,
      appointee_email
    } = req.body;

    if (!appointing_authority || !appointee_name || !employer_signature_base64 || !appointee_signature_base64) {
      return res.status(400).json({ error: 'Missing required fields or signatures.' });
    }

    // Capture audit trail metadata from request headers
    const clientIp = (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown')
      .split(',')[0]
      .trim();
    const userAgent = req.headers['user-agent'] || 'unknown';

    // 1. Save to Neon Postgres
    const sql = neon(process.env.DATABASE_URL);
    const rows = await sql`
      INSERT INTO section_16_2_appointments (
        appointing_authority,
        appointee_name,
        appointee_position,
        effective_date,
        reporting_to,
        employer_signature_base64,
        employer_full_name,
        employer_designation,
        employer_signed_date,
        employer_email,
        appointee_signature_base64,
        appointee_full_name,
        appointee_designation,
        appointee_signed_date,
        appointee_email,
        signer_ip,
        signer_user_agent
      ) VALUES (
        ${appointing_authority},
        ${appointee_name},
        ${appointee_position},
        ${effective_date},
        ${reporting_to},
        ${employer_signature_base64},
        ${employer_full_name},
        ${employer_designation},
        ${employer_signed_date},
        ${employer_email || ''},
        ${appointee_signature_base64},
        ${appointee_full_name},
        ${appointee_designation},
        ${appointee_signed_date},
        ${appointee_email || ''},
        ${clientIp},
        ${userAgent}
      )
      RETURNING id, created_at;
    `;

    const recordId = rows[0].id;
    const savedTimestamp = new Date(rows[0].created_at).toLocaleString('en-ZA', {
      timeZone: 'Africa/Johannesburg',
      dateStyle: 'medium',
      timeStyle: 'medium'
    });

    // 2. Generate Signed A4 PDF with pdf-lib
    const pdfDoc = await PDFDocument.create();
    const page = pdfDoc.addPage([595.28, 841.89]); // A4 Portrait
    const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
    const navy = rgb(0.106, 0.212, 0.365); // #1B365D
    const dark = rgb(0.1, 0.1, 0.1);
    const muted = rgb(0.35, 0.35, 0.35);

    // Header Banner
    page.drawRectangle({ x: 40, y: 765, width: 515, height: 38, color: navy });
    page.drawText('CATHKIN PARK ESTATE (PTY) LTD', { x: 50, y: 786, size: 13, font: fontBold, color: rgb(1, 1, 1) });
    page.drawText(`OHS Act 85 of 1993 — Section 16(2) Appointment | Digital Record #${recordId}`, {
      x: 50, y: 772, size: 8.5, font: fontRegular, color: rgb(0.9, 0.93, 0.97)
    });

    // Appointment Metadata
    let y = 735;
    const drawMetaRow = (label, value) => {
      page.drawText(label, { x: 45, y, size: 9.5, font: fontBold, color: navy });
      page.drawText(String(value || '-'), { x: 215, y, size: 9.5, font: fontRegular, color: dark });
      y -= 18;
    };

    drawMetaRow('Appointing Authority (Sec. 16(1)):', appointing_authority);
    drawMetaRow('Appointee Name (Sec. 16(2)):', appointee_name);
    drawMetaRow('Designation / Position:', appointee_position);
    drawMetaRow('Area of Responsibility:', 'Cathkin Park Estate — All Operational Zones, Facilities & Contractors');
    drawMetaRow('Effective Date:', effective_date);
    drawMetaRow('Reporting To:', reporting_to);

    // Statutory Summary
    y -= 10;
    page.drawText('1. STATUTORY DELEGATION & DUTIES', { x: 45, y, size: 10, font: fontBold, color: navy });
    y -= 16;
    const summaryLines = [
      'In terms of Section 16(2) of the Occupational Health and Safety Act, 1993 (Act No. 85 of 1993),',
      'the Appointee is formally appointed to assist the Chief Executive Officer (Section 16(1)) in the',
      'execution of statutory OHS duties across Cathkin Park Estate, including HIRA enforcement,',
      'subordinate statutory appointments, Section 37(2) contractor control, machinery & infrastructure',
      'inspections, Section 24 / GAR 9 incident investigation, PPE compliance, and stopping unsafe work.'
    ];
    for (const line of summaryLines) {
      page.drawText(line, { x: 45, y, size: 9, font: fontRegular, color: dark });
      y -= 13;
    }

    // Embed PNG Signatures
    const embedDataUrl = async (dataUrl) => {
      const base64Data = dataUrl.replace(/^data:image\/png;base64,/, '');
      return await pdfDoc.embedPng(Buffer.from(base64Data, 'base64'));
    };

    const empSigImg = await embedDataUrl(employer_signature_base64);
    const appSigImg = await embedDataUrl(appointee_signature_base64);

    // Sign-off Columns
    y -= 25;
    page.drawText('2. APPOINTMENT & ACCEPTANCE SIGN-OFF', { x: 45, y, size: 10, font: fontBold, color: navy });
    y -= 20;

    // Left Column: Employer
    page.drawText('PART A: EMPLOYER (SEC. 16(1))', { x: 45, y, size: 9, font: fontBold, color: navy });
    page.drawImage(empSigImg, { x: 45, y: y - 55, width: 180, height: 45 });
    page.drawLine({ start: { x: 45, y: y - 58 }, end: { x: 265, y: y - 58 }, thickness: 0.75, color: dark });
    page.drawText(`Full Name: ${employer_full_name}`, { x: 45, y: y - 73, size: 8.5, font: fontRegular, color: dark });
    page.drawText(`Designation: ${employer_designation}`, { x: 45, y: y - 86, size: 8.5, font: fontRegular, color: dark });
    page.drawText(`Date: ${employer_signed_date}`, { x: 45, y: y - 99, size: 8.5, font: fontRegular, color: dark });

    // Right Column: Appointee
    page.drawText('PART B: APPOINTEE (SEC. 16(2))', { x: 310, y, size: 9, font: fontBold, color: navy });
    page.drawImage(appSigImg, { x: 310, y: y - 55, width: 180, height: 45 });
    page.drawLine({ start: { x: 310, y: y - 58 }, end: { x: 530, y: y - 58 }, thickness: 0.75, color: dark });
    page.drawText(`Full Name: ${appointee_full_name}`, { x: 310, y: y - 73, size: 8.5, font: fontRegular, color: dark });
    page.drawText(`Designation: ${appointee_designation}`, { x: 310, y: y - 86, size: 8.5, font: fontRegular, color: dark });
    page.drawText(`Date: ${appointee_signed_date}`, { x: 310, y: y - 99, size: 8.5, font: fontRegular, color: dark });

    // Audit Footer on PDF
    page.drawText(
      `Cathkin Park Estate (Pty) Ltd • Record #${recordId} • Signed ${savedTimestamp} SAST • IP: ${clientIp}`,
      { x: 45, y: 40, size: 7.5, font: fontRegular, color: muted }
    );

    const pdfBytes = await pdfDoc.save();
    const pdfBuffer = Buffer.from(pdfBytes);

    // 3. Email Signed PDF via Gmail (Nodemailer)
    const recipients = [employer_email, appointee_email].filter(Boolean);
    if (recipients.length > 0 && process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD) {
      const transporter = nodemailer.createTransport({
        service: 'gmail',
        auth: {
          user: process.env.GMAIL_USER,
          pass: process.env.GMAIL_APP_PASSWORD
        }
      });

      const safeName = appointee_name.replace(/[^a-zA-Z0-9_-]/g, '_');
      await transporter.sendMail({
        from: `"Cathkin Park Estate OHS" <${process.env.GMAIL_USER}>`,
        to: recipients.join(', '),
        subject: `Section 16(2) Statutory Appointment — ${appointee_name} (Record #${recordId})`,
        text: `Dear ${employer_full_name} and ${appointee_full_name},\n\nPlease find attached the digitally signed Section 16(2) Statutory Appointment Letter (Record #${recordId}) for ${appointee_name} (${appointee_position}), effective ${effective_date}.\n\nAudit Timestamp: ${savedTimestamp} SAST\nIP Address: ${clientIp}\n\nRegards,\nCathkin Park Estate OHS System`,
        attachments: [
          {
            filename: `Sec_16_2_Appointment_${safeName}_#${recordId}.pdf`,
            content: pdfBuffer,
            contentType: 'application/pdf'
          }
        ]
      });
    }

    const safeName = appointee_name.replace(/[^a-zA-Z0-9_-]/g, '_');
    const pdfFilename = `CEHOA_Sec_16_2_Appointment_${safeName}_#${recordId}.pdf`;

    return res.status(200).json({
      success: true,
      id: recordId,
      emailed_to: recipients,
      filename: pdfFilename,
      pdf_base64: pdfBuffer.toString('base64')
    });
  } catch (error) {
    console.error('Error saving appointment:', error);
    return res.status(500).json({ error: error.message || 'Internal server error' });
  }
}
