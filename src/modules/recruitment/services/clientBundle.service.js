const axios = require('axios');
const archiver = require('archiver');
const ExcelJS = require('exceljs');
const { PassThrough } = require('stream');

const escapeHtml = (val = '') => String(val || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const getAvailabilityBadgeStyle = (availability = '') => {
    const lower = String(availability || '').toLowerCase();
    if (lower.includes('immediate')) {
        return 'background:#dcfce7;color:#15803d;border:1px solid #bbf7d0;';
    }
    if (lower.includes('15')) {
        return 'background:#dbeafe;color:#1d4ed8;border:1px solid #bfdbfe;';
    }
    return 'background:#ffedd5;color:#c2410c;border:1px solid #fed7aa;';
};

const resolveCandidateColumnValue = (c = {}, key = '') => {
    if (c.tableValues && Object.prototype.hasOwnProperty.call(c.tableValues, key)) {
        const v = String(c.tableValues[key] ?? '').trim();
        return v || '-';
    }
    switch (key) {
        case 'candidateName':
            return c.candidateName || '-';
        case 'totalExperience':
            return c.totalExperience !== undefined && c.totalExperience !== null && c.totalExperience !== '' ? `${c.totalExperience} Yrs` : '-';
        case 'relevantExperience':
            return c.relevantExperience !== undefined && c.relevantExperience !== null && c.relevantExperience !== '' ? `${c.relevantExperience} Yrs` : '-';
        case 'currentCTC':
            return c.currentCTC || '-';
        case 'expectedCTC':
            return c.expectedCTC || '-';
        case 'proposedCTC':
            return c.proposedCTC || c.expectedCTC || '-';
        case 'billingRate':
            return c.billingRate ? `${c.billingRate} (${c.rateCardType || 'Monthly'})` : '-';
        case 'noticePeriod':
            return c.noticePeriodConfirmed || c.noticePeriod || '-';
        case 'candidateAvailability':
            return c.candidateAvailability || c.noticePeriodConfirmed || c.noticePeriod || 'TBD';
        case 'currentLocation':
            return c.currentLocation || '-';
        case 'preferredLocation':
            return c.preferredLocation || c.currentLocation || '-';
        case 'currentCompany':
            return c.currentCompany || '-';
        case 'primarySkills':
            return Array.isArray(c.primarySkills) && c.primarySkills.length ? c.primarySkills.join(', ') : '-';
        case 'email':
            return c.email || '-';
        case 'phone':
            return c.phone || '-';
        case 'additionalClientInfo':
            return c.additionalClientInfo || '-';
        case 'submissionComment':
            return c.submissionComment || '-';
        default:
            return c[key] !== undefined && c[key] !== null && String(c[key]).trim() !== '' ? String(c[key]) : '-';
    }
};

const buildBrandedClientEmailHtml = ({
    submissionCode,
    bucketCode,
    position,
    customMessage = '',
    footerMessage = '',
    candidates = [],
    selectedColumns = []
}) => {
    const hasCustomCols = Array.isArray(selectedColumns) && selectedColumns.length > 0;

    const headerCellsHtml = hasCustomCols
        ? `<th style="padding:10px;font-size:12px;color:#0f172a;border:1px solid #e2e8f0;">#</th>${selectedColumns
            .map((col) => `<th style="padding:10px;font-size:12px;color:#0f172a;border:1px solid #e2e8f0;">${escapeHtml(col.label)}</th>`)
            .join('')}`
        : `
              <th style="padding:10px;font-size:12px;color:#0f172a;border:1px solid #e2e8f0;">#</th>
              <th style="padding:10px;font-size:12px;color:#0f172a;border:1px solid #e2e8f0;">Candidate Name</th>
              <th style="padding:10px;font-size:12px;color:#0f172a;border:1px solid #e2e8f0;">Experience</th>
              <th style="padding:10px;font-size:12px;color:#0f172a;border:1px solid #e2e8f0;">Availability</th>
              <th style="padding:10px;font-size:12px;color:#0f172a;border:1px solid #e2e8f0;">Current Location</th>
              <th style="padding:10px;font-size:12px;color:#0f172a;border:1px solid #e2e8f0;">Preferred Location</th>
              <th style="padding:10px;font-size:12px;color:#0f172a;border:1px solid #e2e8f0;">Rate / CTC</th>`;

    const rowsHtml = candidates.map((c, idx) => {
        if (hasCustomCols) {
            const cells = selectedColumns.map((col) => {
                const val = resolveCandidateColumnValue(c, col.key);
                const isName = col.key === 'candidateName';
                return `<td style="padding:10px;font-size:13px;border:1px solid #e2e8f0;${isName ? 'font-weight:600;color:#0f172a;' : 'color:#334155;'}">${escapeHtml(val)}</td>`;
            }).join('');
            return `
            <tr style="background:${idx % 2 === 0 ? '#ffffff' : '#fafafb'};">
              <td style="padding:10px;font-size:13px;color:#475569;border:1px solid #e2e8f0;">${idx + 1}</td>
              ${cells}
            </tr>`;
        }

        const availability = c.candidateAvailability || c.noticePeriodConfirmed || c.noticePeriod || 'TBD';
        const rateText = c.billingRate ? `${c.billingRate} (${c.rateCardType || 'Monthly'})` : (c.proposedCTC || c.expectedCTC || 'As discussed');

        return `
        <tr style="background:${idx % 2 === 0 ? '#ffffff' : '#fafafb'};">
          <td style="padding:10px;font-size:13px;color:#475569;border:1px solid #e2e8f0;">${idx + 1}</td>
          <td style="padding:10px;font-size:13px;font-weight:600;color:#0f172a;border:1px solid #e2e8f0;">${escapeHtml(c.candidateName)}</td>
          <td style="padding:10px;font-size:13px;color:#334155;border:1px solid #e2e8f0;">${escapeHtml(c.totalExperience || 0)} Years</td>
          <td style="padding:10px;font-size:12px;border:1px solid #e2e8f0;">
            <span style="display:inline-block;padding:2px 8px;border-radius:999px;font-weight:600;${getAvailabilityBadgeStyle(availability)}">${escapeHtml(availability)}</span>
          </td>
          <td style="padding:10px;font-size:13px;color:#334155;border:1px solid #e2e8f0;">${escapeHtml(c.currentLocation || '-')}</td>
          <td style="padding:10px;font-size:13px;color:#334155;border:1px solid #e2e8f0;">${escapeHtml(c.preferredLocation || c.currentLocation || '-')}</td>
          <td style="padding:10px;font-size:13px;color:#334155;border:1px solid #e2e8f0;">${escapeHtml(rateText)}</td>
        </tr>`;
    }).join('');

    const messageHtml = customMessage
        ? escapeHtml(customMessage).replace(/\n/g, '<br/>')
        : `Please find below the shortlisted candidate profiles for the <strong>${escapeHtml(position?.title || '')}</strong> position (Bucket ID: <strong>${escapeHtml(bucketCode || submissionCode || '')}</strong>).`;

    return `
    <div style="font-family:Arial,sans-serif;font-size:14px;color:#0f172a;line-height:1.6;">
      <p style="margin:0 0 16px 0;">${messageHtml}</p>
      <table style="width:100%;border-collapse:collapse;border:1px solid #e2e8f0;">
        <thead>
          <tr style="background:#f8fafc;text-align:left;">
            ${headerCellsHtml}
          </tr>
        </thead>
        <tbody>
          ${rowsHtml}
        </tbody>
      </table>
      ${String(footerMessage || '').trim() ? `<p style="margin:16px 0 0 0;">${escapeHtml(footerMessage).replace(/\n/g, '<br/>')}</p>` : ''}
    </div>`;
};

const generateExcelSummaryBuffer = async ({ position, bucketCode, submissionCode, candidates = [], selectedColumns = [] }) => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Shortlisted Candidates');

    const hasCustomCols = Array.isArray(selectedColumns) && selectedColumns.length > 0;

    if (hasCustomCols) {
        sheet.columns = [
            { header: '#', key: 'index', width: 6 },
            ...selectedColumns.map((col) => ({
                header: col.label,
                key: col.key,
                width: Math.max(18, String(col.label || '').length + 6)
            }))
        ];
    } else {
        sheet.columns = [
            { header: '#', key: 'index', width: 6 },
            { header: 'Candidate Name', key: 'candidateName', width: 24 },
            { header: 'Email', key: 'email', width: 28 },
            { header: 'Phone', key: 'phone', width: 16 },
            { header: 'Total Experience (Yrs)', key: 'totalExperience', width: 20 },
            { header: 'Relevant Experience (Yrs)', key: 'relevantExperience', width: 22 },
            { header: 'Current Company', key: 'currentCompany', width: 22 },
            { header: 'Current CTC', key: 'currentCTC', width: 15 },
            { header: 'Expected / Proposed CTC', key: 'proposedCTC', width: 22 },
            { header: 'Billing Rate / Rate Card', key: 'billingRate', width: 22 },
            { header: 'Primary Skills', key: 'primarySkills', width: 32 },
            { header: 'Current Location', key: 'currentLocation', width: 20 },
            { header: 'Preferred Location', key: 'preferredLocation', width: 22 },
            { header: 'Availability / Notice Period', key: 'availability', width: 24 },
            { header: 'Additional Info / Comments', key: 'comments', width: 32 }
        ];
    }

    sheet.getRow(1).eachCell((cell) => {
        cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF4338CA' } };
    });

    candidates.forEach((c, idx) => {
        if (hasCustomCols) {
            const row = { index: idx + 1 };
            selectedColumns.forEach((col) => {
                row[col.key] = resolveCandidateColumnValue(c, col.key);
            });
            sheet.addRow(row);
        } else {
            sheet.addRow({
                index: idx + 1,
                candidateName: c.candidateName,
                email: c.email,
                phone: c.phone,
                totalExperience: c.totalExperience || 0,
                relevantExperience: c.relevantExperience || 0,
                currentCompany: c.currentCompany || '',
                currentCTC: c.currentCTC || '',
                proposedCTC: c.proposedCTC || c.expectedCTC || '',
                billingRate: c.billingRate ? `${c.billingRate} (${c.rateCardType || 'Monthly'})` : '',
                primarySkills: (c.primarySkills || []).join(', '),
                currentLocation: c.currentLocation || '',
                preferredLocation: c.preferredLocation || '',
                availability: c.candidateAvailability || c.noticePeriodConfirmed || c.noticePeriod || '',
                comments: [c.additionalClientInfo, c.submissionComment].filter(Boolean).join(' | ')
            });
        }
    });

    sheet.addRow([]);
    sheet.addRow({ candidateName: `Position: ${position.title} (${position.positionCode}) | Bucket: ${bucketCode || submissionCode}` });

    return Buffer.from(await workbook.xlsx.writeBuffer());
};

const generateZipResumesBuffer = async (candidates = []) => {
    const archive = archiver('zip', { zlib: { level: 6 } });
    const stream = new PassThrough();
    const chunks = [];
    stream.on('data', (chunk) => chunks.push(chunk));

    const donePromise = new Promise((resolve, reject) => {
        stream.on('end', () => resolve(Buffer.concat(chunks)));
        archive.on('error', reject);
    });

    archive.pipe(stream);

    for (let i = 0; i < candidates.length; i += 1) {
        const cand = candidates[i];
        if (!cand.resumeUrl) continue;
        try {
            const resp = await axios.get(cand.resumeUrl, { responseType: 'arraybuffer', timeout: 15000 });
            const safeName = String(cand.candidateName || `Candidate_${i + 1}`).replace(/[^a-zA-Z0-9._-]/g, '_');
            const extMatch = String(cand.resumeFileName || cand.resumeUrl).match(/\.(pdf|docx?|txt)(?:\?|$)/i);
            const ext = extMatch ? extMatch[1].toLowerCase() : 'pdf';
            archive.append(Buffer.from(resp.data), { name: `${i + 1}_${safeName}.${ext}` });
        } catch (err) {
            console.warn(`[Recruitment Bundle] Could not fetch resume for ${cand.candidateName}:`, err.message);
        }
    }

    await archive.finalize();
    return donePromise;
};

/**
 * Generates a valid single/multi-page PDF summary document without headless browser dependencies.
 */
const generateSimpleSummaryPdfBuffer = ({ position, bucketCode, submissionCode, clientName, candidates = [] }) => {
    const sanitizePdfText = (s = '') => String(s || '')
        .replace(/[^\x20-\x7E]/g, ' ')
        .replace(/\\/g, '\\\\')
        .replace(/\(/g, '\\(')
        .replace(/\)/g, '\\)');

    const lines = [
        `TalentCIO Recruitment Update - Shortlisted Candidate Summary`,
        `Position: ${position.title} (${position.positionCode}) | Client: ${clientName}`,
        `Bucket: ${bucketCode || '-'} | Submission: ${submissionCode} | Total Candidates: ${candidates.length}`,
        `Generated: ${new Date().toISOString().slice(0, 10)}`,
        `--------------------------------------------------------------------------------`
    ];

    candidates.forEach((c, idx) => {
        lines.push(`${idx + 1}. ${c.candidateName} | Exp: ${c.totalExperience || 0} yrs | Notice: ${c.candidateAvailability || c.noticePeriodConfirmed || c.noticePeriod || 'TBD'}`);
        lines.push(`   Email: ${c.email || '-'} | Phone: ${c.phone || '-'} | Loc: ${c.currentLocation || '-'} -> ${c.preferredLocation || '-'}`);
        lines.push(`   Skills: ${(c.primarySkills || []).slice(0, 8).join(', ') || '-'}`);
        if (c.billingRate || c.proposedCTC || c.submissionComment) {
            lines.push(`   Rate/CTC: ${c.billingRate || c.proposedCTC || '-'} | Note: ${c.submissionComment || '-'}`);
        }
        lines.push('');
    });

    const pages = [];
    const linesPerPage = 44;
    for (let i = 0; i < lines.length; i += linesPerPage) {
        pages.push(lines.slice(i, i + linesPerPage));
    }
    if (!pages.length) pages.push(['Empty Summary']);

    const objects = [];
    const addObject = (body) => {
        objects.push(body);
        return objects.length;
    };

    const fontId = addObject('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
    const pageIds = [];
    const pagesPlaceholderId = addObject(''); // placeholder for /Pages

    for (const pageLines of pages) {
        const streamCommands = ['BT', '/F1 10 Tf', '40 760 Td', '15 TL'];
        pageLines.forEach((ln, idx) => {
            if (idx === 0) streamCommands.push(`(${sanitizePdfText(ln)}) Tj`);
            else streamCommands.push(`T* (${sanitizePdfText(ln)}) Tj`);
        });
        streamCommands.push('ET');
        const contentStr = streamCommands.join('\n');
        const contentId = addObject(`<< /Length ${Buffer.byteLength(contentStr, 'utf8')} >>\nstream\n${contentStr}\nendstream`);
        const pageId = addObject(`<< /Type /Page /Parent ${pagesPlaceholderId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`);
        pageIds.push(pageId);
    }

    objects[pagesPlaceholderId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;
    const catalogId = addObject(`<< /Type /Catalog /Pages ${pagesPlaceholderId} 0 R >>`);

    let pdf = '%PDF-1.4\n';
    const offsets = [0];
    objects.forEach((obj, idx) => {
        offsets.push(Buffer.byteLength(pdf, 'utf8'));
        pdf += `${idx + 1} 0 obj\n${obj}\nendobj\n`;
    });

    const xrefOffset = Buffer.byteLength(pdf, 'utf8');
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i < offsets.length; i += 1) {
        pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
    }
    pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;

    return Buffer.from(pdf, 'utf8');
};

module.exports = {
    buildBrandedClientEmailHtml,
    generateExcelSummaryBuffer,
    generateZipResumesBuffer,
    generateSimpleSummaryPdfBuffer
};
