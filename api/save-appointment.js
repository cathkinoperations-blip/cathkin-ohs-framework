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

    const clientIp = (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown')
      .split(',')[0]
      .trim();
    const userAgent = req.headers['user-agent'] || 'unknown';

    // 1. Insert into Neon Postgres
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

    // 2. Generate Complete 1:1 A4 PDF with pdf-lib
    const pdfDoc = await PDFDocument.create();
    const page = pdfDoc.addPage([595.28, 841.89]); // A4 Portrait
    const fontRegular = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
    const fontItalic = await pdfDoc.embedFont(StandardFonts.HelveticaOblique);

    const navy = rgb(0.106, 0.212, 0.365);      // #1B365D
    const subNavy = rgb(0.173, 0.310, 0.510);   // #2c4f82
    const tintBg = rgb(0.933, 0.949, 0.969);    // #eef2f7
    const boxBg = rgb(0.957, 0.969, 0.984);     // #f4f7fb
    const borderCol = rgb(0.690, 0.745, 0.773); // #b0bec5
    const dark = rgb(0.10, 0.10, 0.10);
    const muted = rgb(0.35, 0.35, 0.35);

    const leftX = 40;
    const contentW = 515.28;

    const drawWrappedText = (text, x, startY, maxWidth, font, size, lineHeight, color = dark) => {
      const words = text.split(' ');
      let line = '';
      let currY = startY;
      for (let i = 0; i < words.length; i++) {
        const testLine = line ? `${line} ${words[i]}` : words[i];
        const width = font.widthOfTextAtSize(testLine, size);
        if (width > maxWidth && line) {
          page.drawText(line, { x, y: currY, size, font, color });
          currY -= lineHeight;
          line = words[i];
        } else {
          line = testLine;
        }
      }
      if (line) {
        page.drawText(line, { x, y: currY, size, font, color });
        currY -= lineHeight;
      }
      return currY;
    };

    // --- Controlled Document Header Table ---
    let y = 805;
    page.drawRectangle({ x: leftX, y: y - 22, width: contentW, height: 22, color: navy });
    page.drawText("CATHKIN ESTATES HOME OWNERS' ASSOCIATION NPC", {
      x: leftX + 7, y: y - 15, size: 10, font: fontBold, color: rgb(1, 1, 1)
    });
    page.drawText('Reg. No.: 2004/012469/08', {
      x: leftX + contentW - 122, y: y - 14, size: 8, font: fontRegular, color: rgb(0.86, 0.90, 0.95)
    });
    y -= 22;

    page.drawRectangle({ x: leftX, y: y - 15, width: contentW, height: 15, color: subNavy });
    page.drawText('Occupational Health & Safety Management System — Statutory Appointments Register', {
      x: leftX + 7, y: y - 11, size: 7.5, font: fontRegular, color: rgb(0.91, 0.93, 0.96)
    });
    y -= 15;

    const drawHeaderMetaRow = (l1, v1, l2, v2, rowY) => {
      const h = 15;
      page.drawRectangle({ x: leftX, y: rowY - h, width: 110, height: h, color: tintBg, borderColor: navy, borderWidth: 0.6 });
      page.drawRectangle({ x: leftX + 110, y: rowY - h, width: 147.64, height: h, borderColor: navy, borderWidth: 0.6 });
      page.drawRectangle({ x: leftX + 257.64, y: rowY - h, width: 110, height: h, color: tintBg, borderColor: navy, borderWidth: 0.6 });
      page.drawRectangle({ x: leftX + 367.64, y: rowY - h, width: 147.64, height: h, borderColor: navy, borderWidth: 0.6 });

      page.drawText(l1, { x: leftX + 5, y: rowY - 11, size: 7.5, font: fontBold, color: navy });
      page.drawText(v1, { x: leftX + 115, y: rowY - 11, size: 7.5, font: fontRegular, color: dark });
      page.drawText(l2, { x: leftX + 262.64, y: rowY - 11, size: 7.5, font: fontBold, color: navy });
      page.drawText(v2, { x: leftX + 372.64, y: rowY - 11, size: 7.5, font: fontRegular, color: dark });
    };

    drawHeaderMetaRow('Document No.:', 'CEHOA-OHS-APPT-16.2', 'Revision / Date:', 'Rev 02 — December 2026', y);
    y -= 15;
    drawHeaderMetaRow('Statutory Ref.:', 'OHS Act 85 of 1993, Sec. 16(2)', 'Classification:', 'Controlled Statutory Record', y);
    y -= 22;

    // --- Document Title Banner ---
    page.drawRectangle({ x: leftX, y: y - 20, width: contentW, height: 20, color: navy });
    const titleText = 'STATUTORY APPOINTMENT: ASSISTANT TO CHIEF EXECUTIVE OFFICER — SECTION 16(2)';
    const titleW = fontBold.widthOfTextAtSize(titleText, 9);
    page.drawText(titleText, { x: leftX + (contentW - titleW) / 2, y: y - 13.5, size: 9, font: fontBold, color: rgb(1, 1, 1) });
    y -= 26;

    // --- Appointment Particulars Grid ---
    const metaRows = [
      ['Appointing Authority (Sec. 16(1)):', appointing_authority],
      ['Appointee Name (Sec. 16(2)):', appointee_name],
      ['Designation / Position:', appointee_position],
      ['Area of Responsibility:', 'Cathkin Estates HOA — All Operational Zones, Facilities, Infrastructure & Contractors'],
      ['Effective Date of Appointment:', effective_date],
      ['Reporting To:', reporting_to]
    ];

    for (const [label, val] of metaRows) {
      const h = 16;
      page.drawRectangle({ x: leftX, y: y - h, width: 150, height: h, color: tintBg, borderColor: borderCol, borderWidth: 0.6 });
      page.drawRectangle({ x: leftX + 150, y: y - h, width: contentW - 150, height: h, borderColor: borderCol, borderWidth: 0.6 });
      page.drawText(label, { x: leftX + 6, y: y - 11.5, size: 8, font: fontBold, color: navy });
      page.drawText(String(val || '-'), {
        x: leftX + 156,
        y: y - 11.5,
        size: 8,
        font: label === 'Area of Responsibility:' ? fontRegular : fontBold,
        color: label === 'Area of Responsibility:' ? dark : navy
      });
      y -= h;
    }
    y -= 12;

    // --- Section 1: Statutory Authority & Delegation ---
    page.drawText('1. STATUTORY AUTHORITY & DELEGATION', { x: leftX, y, size: 8.5, font: fontBold, color: navy });
    page.drawLine({ start: { x: leftX, y: y - 2.5 }, end: { x: leftX + contentW, y: y - 2.5 }, thickness: 1, color: navy });
    y -= 13;

    y = drawWrappedText(
      "In terms of Section 16(2) of the Occupational Health and Safety Act, 1993 (Act No. 85 of 1993), I, the undersigned Chief Executive Officer / Section 16(1) Appointee of Cathkin Estates Home Owners' Association NPC (Reg. No. 2004/012469/08), hereby formally appoint you, as identified above, to assist me in the execution of my statutory duties imposed by Section 16(1) of the Act within your designated area of operational control.",
      leftX, y, contentW, fontRegular, 8, 10.5
    );
    y -= 2;
    y = drawWrappedText(
      'This appointment is exercised subject to my overall control and directions, and does not relieve me of my overarching statutory accountability as Chief Executive Officer under Section 16(1) of the Act.',
      leftX, y, contentW, fontRegular, 8, 10.5
    );
    y -= 6;

    // --- Section 2: Duties, Powers & Responsibilities ---
    page.drawText('2. DUTIES, POWERS & RESPONSIBILITIES', { x: leftX, y, size: 8.5, font: fontBold, color: navy });
    page.drawLine({ start: { x: leftX, y: y - 2.5 }, end: { x: leftX + contentW, y: y - 2.5 }, thickness: 1, color: navy });
    y -= 13;

    y = drawWrappedText(
      'Within your scope of authority and operational control at Cathkin Estates HOA, you are empowered and required to ensure reasonable compliance with the OHS Act and its Regulations, specifically to:',
      leftX, y, contentW, fontRegular, 8, 10.5
    );
    y -= 2;

    const duties = [
      ["1. Compliance Management:", "Implement, enforce, and maintain the Association's Occupational Health and Safety Management System, policies, Safe Work Procedures (SWPs), and statutory registers."],
      ['2. Hazard Identification & Risk Assessment (HIRA):', 'Ensure baseline and issue-based risk assessments are conducted, documented, reviewed, and communicated prior to operational activities.'],
      ['3. Subordinate Statutory Appointments:', 'Recommend and oversee mandatory appointments (including Section 16(2) subordinates, Section 17 Health & Safety Representatives, Section 19 Committees, GMR 2(1) Machinery Supervisors, Construction Regulation appointees, First Aiders, and Fire Marshals).'],
      ['4. Contractor & Visitor Control (Sec. 37(2)):', 'Enforce Section 37(2) written mandatory agreements, safety file approvals, inductions, and permit-to-work systems for all contractors operating on the Estate.'],
      ['5. Plant, Machinery & Facilities:', 'Ensure all machinery, vehicles, electrical installations, pressure equipment, and estate infrastructure are maintained in a safe condition and inspected per statutory schedules.'],
      ['6. Incident Reporting & Investigation (Sec. 24 & GAR 9):', 'Ensure all workplace injuries, occupational diseases, and near-misses are promptly reported, recorded, investigated, and where applicable, reported to the Department of Employment and Labour.'],
      ['7. Training & PPE:', 'Verify that employees receive job-specific OHS training, competency verification, and appropriate Personal Protective Equipment (PPE) free of charge.'],
      ['8. Authority to Stop Unsafe Work:', 'Exercise immediate authority to suspend any activity, plant, or contractor operation that poses an imminent threat to health or safety until corrective action is verified.']
    ];

    for (const [heading, desc] of duties) {
      y = drawWrappedText(`${heading} ${desc}`, leftX + 8, y, contentW - 8, fontRegular, 7.7, 9.8);
      y -= 1.5;
    }
    y -= 4;

    // --- Statutory Notice Box ---
    const boxH = 38;
    page.drawRectangle({ x: leftX, y: y - boxH, width: contentW, height: boxH, color: boxBg, borderColor: borderCol, borderWidth: 0.5 });
    page.drawRectangle({ x: leftX, y: y - boxH, width: 3, height: boxH, color: navy });
    drawWrappedText(
      'Statutory Reference — Section 16(2) of Act 85 of 1993: "Without derogating from his responsibility or liability in terms of subsection (1), a chief executive officer may assign any duty contemplated in the said subsection, to any person under his control, which person shall act subject to the control and directions of the chief executive officer." You are required to familiarize yourself thoroughly with the provisions of the OHS Act and its applicable Regulations.',
      leftX + 8, y - 9.5, contentW - 14, fontItalic, 7.3, 9.2
    );
    y -= (boxH + 10);

    // --- Section 3: Appointment & Acceptance Sign-Off ---
    page.drawText('3. APPOINTMENT & ACCEPTANCE SIGN-OFF', { x: leftX, y, size: 8.5, font: fontBold, color: navy });
    page.drawLine({ start: { x: leftX, y: y - 2.5 }, end: { x: leftX + contentW, y: y - 2.5 }, thickness: 1, color: navy });
    y -= 8;

    const halfW = contentW / 2;
    const headerH = 16;
    const bodyH = 148;

    page.drawRectangle({ x: leftX, y: y - headerH, width: halfW, height: headerH, color: navy, borderColor: navy, borderWidth: 0.7 });
    page.drawRectangle({ x: leftX + halfW, y: y - headerH, width: halfW, height: headerH, color: navy, borderColor: navy, borderWidth: 0.7 });
    page.drawText('PART A: EMPLOYER APPOINTMENT (SECTION 16(1))', { x: leftX + 6, y: y - 11.5, size: 7.5, font: fontBold, color: rgb(1, 1, 1) });
    page.drawText('PART B: APPOINTEE ACCEPTANCE (SECTION 16(2))', { x: leftX + halfW + 6, y: y - 11.5, size: 7.5, font: fontBold, color: rgb(1, 1, 1) });
    y -= headerH;

    page.drawRectangle({ x: leftX, y: y - bodyH, width: halfW, height: bodyH, borderColor: navy, borderWidth: 0.7 });
    page.drawRectangle({ x: leftX + halfW, y: y - bodyH, width: halfW, height: bodyH, borderColor: navy, borderWidth: 0.7 });

    const embedDataUrl = async (dataUrl) => {
      const base64Data = dataUrl.replace(/^data:image\/png;base64,/, '');
      return await pdfDoc.embedPng(Buffer.from(base64Data, 'base64'));
    };
    const empSigImg = await embedDataUrl(employer_signature_base64);
    const appSigImg = await embedDataUrl(appointee_signature_base64);

    // Part A Content
    drawWrappedText(
      'I hereby make this appointment in terms of Section 16(2) of the OHS Act 85 of 1993 and confirm that the appointee holds the requisite authority and resources to discharge these duties.',
      leftX + 6, y - 10, halfW - 12, fontRegular, 7.2, 8.8
    );
    page.drawImage(empSigImg, { x: leftX + 20, y: y - 76, width: 170, height: 42 });
    page.drawLine({ start: { x: leftX + 8, y: y - 78 }, end: { x: leftX + halfW - 8, y: y - 78 }, thickness: 0.6, color: dark });
    page.drawText('Signature of Chief Executive Officer (Sec. 16(1))', { x: leftX + 48, y: y - 87, size: 6.8, font: fontRegular, color: muted });
    page.drawText(`Full Name: ${employer_full_name}`, { x: leftX + 6, y: y - 100, size: 7.8, font: fontRegular, color: dark });
    page.drawText(`Designation: ${employer_designation}`, { x: leftX + 6, y: y - 112, size: 7.8, font: fontRegular, color: dark });
    page.drawText(`Date: ${employer_signed_date}`, { x: leftX + 6, y: y - 124, size: 7.8, font: fontRegular, color: dark });
    page.drawText(`Email: ${employer_email || '-'}`, { x: leftX + 6, y: y - 136, size: 7.8, font: fontRegular, color: dark });

    // Part B Content
    const rightX = leftX + halfW;
    drawWrappedText(
      'I hereby accept this Section 16(2) appointment, acknowledge receipt of a copy hereof, and confirm that I understand the statutory duties, powers, and responsibilities assigned to me.',
      rightX + 6, y - 10, halfW - 12, fontRegular, 7.2, 8.8
    );
    page.drawImage(appSigImg, { x: rightX + 20, y: y - 76, width: 170, height: 42 });
    page.drawLine({ start: { x: rightX + 8, y: y - 78 }, end: { x: rightX + halfW - 8, y: y - 78 }, thickness: 0.6, color: dark });
    page.drawText('Signature of Appointee (Sec. 16(2))', { x: rightX + 65, y: y - 87, size: 6.8, font: fontRegular, color: muted });
    page.drawText(`Full Name: ${appointee_full_name}`, { x: rightX + 6, y: y - 100, size: 7.8, font: fontRegular, color: dark });
    page.drawText(`Designation: ${appointee_designation}`, { x: rightX + 6, y: y - 112, size: 7.8, font: fontRegular, color: dark });
    page.drawText(`Date: ${appointee_signed_date}`, { x: rightX + 6, y: y - 124, size: 7.8, font: fontRegular, color: dark });
    page.drawText(`Email: ${appointee_email || '-'}`, { x: rightX + 6, y: y - 136, size: 7.8, font: fontRegular, color: dark });

    // --- Controlled Footer ---
    const footerY = 32;
    page.drawLine({ start: { x: leftX, y: footerY + 10 }, end: { x: leftX + contentW, y: footerY + 10 }, thickness: 0.8, color: navy });
    page.drawText(
      `Cathkin Estates Home Owners' Association NPC (2004/012469/08) • Record #${recordId} • ${savedTimestamp} SAST`,
      { x: leftX, y: footerY, size: 6.8, font: fontRegular, color: muted }
    );
    page.drawText('Page 1 of 1', { x: leftX + contentW - 36, y: footerY, size: 6.8, font: fontRegular, color: muted });

    const pdfBytes = await pdfDoc.save();
    const pdfBuffer = Buffer.from(pdfBytes);
    const safeName = appointee_name.replace(/[^a-zA-Z0-9_-]/g, '_');
    const pdfFilename = `CEHOA_Sec_16_2_Appointment_${safeName}_#${recordId}.pdf`;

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

      await transporter.sendMail({
        from: `"Cathkin Estates HOA OHS" <${process.env.GMAIL_USER}>`,
        to: recipients.join(', '),
        subject: `Section 16(2) Statutory Appointment — ${appointee_name} (Record #${recordId})`,
        text: `Dear ${employer_full_name} and ${appointee_full_name},\n\nPlease find attached the digitally signed Section 16(2) Statutory Appointment Letter (Record #${recordId}) for ${appointee_name} (${appointee_position}), effective ${effective_date}, issued by Cathkin Estates Home Owners' Association NPC (Reg. No. 2004/012469/08).\n\nAudit Timestamp: ${savedTimestamp} SAST\nIP Address: ${clientIp}\n\nRegards,\nCathkin Estates HOA OHS System`,
        attachments: [
          {
            filename: pdfFilename,
            content: pdfBuffer,
            contentType: 'application/pdf'
          }
        ]
      });
    }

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
