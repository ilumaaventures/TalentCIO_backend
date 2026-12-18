const Candidate = require('../../model/candidate.model');
const { HiringRequest, HRRAuditLog } = require('../../model/hiringRequest.model');
const TAEmailLog = require('../../model/taEmailLog.model');
const Client = require('../../../client/client.model');
const Company = require('../../../company/company.model');
const { sendEmailForCompany, getCompanyEmailSettings, pickEmailAccount } = require('../../../../services/companyEmailService');
const { uploadBufferToCloudinary } = require('../../../../config/cloudinary');
const { isProfileSharedCandidate } = require('../../utils/candidateAccess');
const multer = require('multer');
const ExcelJS = require('exceljs');

const shareCandidateAttachmentUpload = multer({
    storage: multer.memoryStorage(),
    limits: {
        fileSize: 25 * 1024 * 1024 // 25 MB max individual file size
    },
    fileFilter: (req, file, cb) => {
        const allowedExtensions = ['pdf', 'zip', 'doc', 'docx'];
        const ext = (file.originalname || '').split('.').pop().toLowerCase();
        if (!allowedExtensions.includes(ext)) {
            return cb(new Error(`Unsupported file type (.${ext}). Only PDF (.pdf), ZIP (.zip), and Microsoft Word (.doc, .docx) are allowed.`));
        }
        cb(null, true);
    }
});

/**
 * Check if candidate is currently in Phase 2
 */
const isCandidateInPhase2 = (candidate) => {
    if (!candidate) return false;

    // 1. Explicit dynamic phase order
    if (Number(candidate.currentPhaseOrder) === 2) {
        return true;
    }

    // 2. Profile shared flags
    if (candidate.profileShared === true || candidate.isProfileShared === true || candidate.profileSharedAt) {
        return true;
    }

    // 3. Phase 1 decisions that advance to Phase 2
    if (candidate.decision === 'Shortlisted' || candidate.decision === 'Profile Shared' || candidate.decision === 'Selected') {
        return true;
    }

    // 4. Phase 2 decisions or interview status
    if ((candidate.phase2Decision && candidate.phase2Decision !== 'None') ||
        (candidate.phase2InterviewStatus && candidate.phase2InterviewStatus !== 'None') ||
        candidate.phase2InterviewerFeedback) {
        return true;
    }

    // 5. Interview rounds in Phase 2
    if (Array.isArray(candidate.interviewRounds) && candidate.interviewRounds.some(r => Number(r.phaseOrder || r.phase || r.roundNumber) === 2)) {
        return true;
    }

    const hasPhase1Dropped = ['Rejected', 'Did Not Turn Up', 'Left in between'].includes(candidate.decision);
    if (hasPhase1Dropped) return false;

    return isProfileSharedCandidate(candidate);
};

/**
 * Format field values for candidate profile columns
 */
const formatCandidateFieldValue = (candidate, fieldKey) => {
    switch (fieldKey) {
        case 'candidateName':
            return candidate.candidateName || '—';
        case 'expectedCTC':
            if (candidate.expectedCTC !== undefined && candidate.expectedCTC !== null && candidate.expectedCTC !== '') {
                const val = Number(candidate.expectedCTC);
                return !isNaN(val) ? `₹ ${val.toLocaleString('en-IN')} LPA` : String(candidate.expectedCTC);
            }
            return '—';
        case 'currentCTC':
            if (candidate.currentCTC !== undefined && candidate.currentCTC !== null && candidate.currentCTC !== '') {
                const val = Number(candidate.currentCTC);
                return !isNaN(val) ? `₹ ${val.toLocaleString('en-IN')} LPA` : String(candidate.currentCTC);
            }
            return '—';
        case 'noticePeriod':
            return candidate.noticePeriod ? `${candidate.noticePeriod} Days` : '—';
        case 'currentLocation':
            return candidate.currentLocation || '—';
        case 'totalExperience':
            return candidate.totalExperience !== undefined && candidate.totalExperience !== null && candidate.totalExperience !== ''
                ? `${candidate.totalExperience} Yrs`
                : '—';
        case 'relevantExperience':
            return candidate.relevantExperience !== undefined && candidate.relevantExperience !== null && candidate.relevantExperience !== ''
                ? `${candidate.relevantExperience} Yrs`
                : '—';
        case 'currentCompany':
            return candidate.currentCompany || '—';
        case 'preferredLocation':
            return candidate.preferredLocation || '—';
        case 'qualification':
            return candidate.qualification || '—';
        case 'tatToJoin':
            return candidate.tatToJoin ? `${candidate.tatToJoin} Days` : '—';
        case 'mustHaveSkills':
            if (Array.isArray(candidate.mustHaveSkills)) {
                return candidate.mustHaveSkills.map(s => typeof s === 'object' ? s.skill : s).filter(Boolean).join(', ') || '—';
            }
            return candidate.mustHaveSkills || '—';
        case 'niceToHaveSkills':
            if (Array.isArray(candidate.niceToHaveSkills)) {
                return candidate.niceToHaveSkills.map(s => typeof s === 'object' ? s.skill : s).filter(Boolean).join(', ') || '—';
            }
            return candidate.niceToHaveSkills || '—';
        case 'inHandOffer':
            return candidate.inHandOffer ? `Yes (${candidate.offerCompany || ''} - ₹${candidate.offerCTC || ''} LPA)` : 'No';
        case 'preference':
            return candidate.preference || '—';
        case 'email':
            return candidate.email || '—';
        case 'mobile':
            return candidate.mobile || '—';
        default:
            return candidate[fieldKey] !== undefined && candidate[fieldKey] !== null ? String(candidate[fieldKey]) : '—';
    }
};

const escapeHtml = (value) => String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const AVATAR_PALETTES = [
    { bg: '#ede9fe', text: '#6d28d9' },
    { bg: '#fce7f3', text: '#be185d' },
    { bg: '#dcfce7', text: '#15803d' },
    { bg: '#f3e8ff', text: '#7e22ce' },
    { bg: '#fef3c7', text: '#b45309' },
    { bg: '#dbeafe', text: '#1d4ed8' }
];

const getInitials = (name) => {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
        return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
    }
    return String(name || '?').slice(0, 2).toUpperCase();
};

const getResolvedCellValue = (cand, colKey, cellOverrides = {}) => {
    const candOverrides = cellOverrides && typeof cellOverrides === 'object'
        ? (cellOverrides[String(cand._id)] || {})
        : {};
    const hasOverride = Object.prototype.hasOwnProperty.call(candOverrides, colKey);
    return hasOverride
        ? (String(candOverrides[colKey] ?? '').trim() || '—')
        : formatCandidateFieldValue(cand, colKey);
};

const formatAvailabilityBadgeHtml = (val) => {
    const text = String(val || '—').trim();
    if (!text || text === '—') return escapeHtml(text);
    const lower = text.toLowerCase();
    let bg = '#dbeafe';
    let color = '#1d4ed8';
    let prefix = '';
    if (lower.includes('immediate') || lower === '0 days' || lower === '0') {
        bg = '#dcfce7';
        color = '#15803d';
        prefix = '⚡ ';
    } else {
        const numMatch = text.match(/(\d+)/);
        const days = numMatch ? Number(numMatch[1]) : null;
        if (days !== null && days >= 30) {
            bg = '#ffedd5';
            color = '#c2410c';
        }
    }
    return `<span style="display: inline-block; padding: 3px 10px; border-radius: 999px; background-color: ${bg}; color: ${color}; font-size: 11.5px; font-weight: 700; white-space: nowrap;">${prefix}${escapeHtml(text)}</span>`;
};

const buildPositionSummaryStats = (candidates = [], hiringRequest = null) => {
    const count = candidates.length;
    const expValues = candidates
        .map(c => Number(c.totalExperience))
        .filter(n => !Number.isNaN(n) && n >= 0);
    let expLabel = 'Experienced';
    if (expValues.length > 0) {
        const minExp = Math.min(...expValues);
        const maxExp = Math.max(...expValues);
        expLabel = minExp === maxExp ? `${minExp} Years` : `${minExp} – ${maxExp} Years`;
    }

    const locCounts = new Map();
    candidates.forEach(c => {
        const loc = String(c.currentLocation || '').trim();
        if (loc) locCounts.set(loc, (locCounts.get(loc) || 0) + 1);
    });
    let topLoc = hiringRequest?.requirements?.location || 'Multiple Locations';
    let maxLocCount = 0;
    for (const [loc, cnt] of locCounts.entries()) {
        if (cnt > maxLocCount) {
            maxLocCount = cnt;
            topLoc = loc;
        }
    }
    if (maxLocCount > 1 && count > 1) {
        topLoc = `${topLoc} (Majority)`;
    }

    const noticeValues = candidates
        .map(c => (c.noticePeriod !== undefined && c.noticePeriod !== null && c.noticePeriod !== '' ? Number(c.noticePeriod) : null))
        .filter(n => n !== null && !Number.isNaN(n));
    let availLabel = 'Immediate – 30 Days';
    if (noticeValues.length > 0) {
        const minN = Math.min(...noticeValues);
        const maxN = Math.max(...noticeValues);
        const minStr = minN === 0 ? 'Immediate' : `${minN} Days`;
        const maxStr = maxN === 0 ? 'Immediate' : `${maxN} Days`;
        availLabel = minStr === maxStr ? minStr : `${minStr} – ${maxStr}`;
    }

    return { count, expLabel, topLoc, availLabel };
};

/**
 * Format styled lavender-themed HTML table of candidates for email clients (Gmail, Outlook compatible)
 */
const generateCandidatesExcelHtmlTable = (candidates, selectedColumns, cellOverrides = {}) => {
    if (!Array.isArray(candidates) || candidates.length === 0 || !Array.isArray(selectedColumns) || selectedColumns.length === 0) {
        return '';
    }

    const headerThs = selectedColumns.map(col => `
        <th style="padding: 11px 14px; text-align: left; font-size: 12.5px; font-weight: 700; color: #1e1b4b; background-color: #dcd3fa; border-bottom: 1px solid #c4b5fd; white-space: nowrap;">
            ${escapeHtml(col.label || col.key)}
        </th>
    `).join('');

    const rowsHtml = candidates.map((cand, idx) => {
        const rowBg = idx % 2 === 0 ? '#ffffff' : '#faf8ff';
        const palette = AVATAR_PALETTES[idx % AVATAR_PALETTES.length];
        const initials = escapeHtml(getInitials(cand.candidateName));

        const tds = selectedColumns.map(col => {
            const val = getResolvedCellValue(cand, col.key, cellOverrides);
            if (col.key === 'candidateName') {
                return `
                    <td style="padding: 10px 14px; font-size: 13px; color: #0f172a; font-weight: 600; border-bottom: 1px solid #ede9fe; vertical-align: middle; white-space: nowrap;">
                        <span style="display: inline-block; width: 26px; height: 26px; line-height: 26px; text-align: center; border-radius: 50%; background-color: ${palette.bg}; color: ${palette.text}; font-size: 10.5px; font-weight: 700; margin-right: 8px; vertical-align: middle;">${initials}</span>
                        <span style="vertical-align: middle;">${escapeHtml(val)}</span>
                    </td>
                `;
            }
            if (col.key === 'noticePeriod') {
                return `
                    <td style="padding: 10px 14px; font-size: 12.5px; border-bottom: 1px solid #ede9fe; vertical-align: middle;">
                        ${formatAvailabilityBadgeHtml(val)}
                    </td>
                `;
            }
            if (col.key === 'currentLocation' || col.key === 'preferredLocation') {
                return `
                    <td style="padding: 10px 14px; font-size: 12.5px; color: #334155; border-bottom: 1px solid #ede9fe; vertical-align: middle;">
                        ${escapeHtml(val || '—')}
                    </td>
                `;
            }
            return `
                <td style="padding: 10px 14px; font-size: 12.5px; color: #334155; border-bottom: 1px solid #ede9fe; vertical-align: middle;">
                    ${escapeHtml(val).replace(/\n/g, '<br/>')}
                </td>
            `;
        }).join('');

        return `
            <tr style="background-color: ${rowBg};">
                <td style="padding: 10px 12px; text-align: center; font-size: 12.5px; font-weight: 600; color: #475569; border-bottom: 1px solid #ede9fe; vertical-align: middle;">
                    ${idx + 1}
                </td>
                ${tds}
            </tr>
        `;
    }).join('');

    return `
        <div style="border: 1px solid #ddd6fe; border-radius: 10px; overflow: hidden; margin: 12px 0 20px;">
            <table style="width: 100%; border-collapse: collapse; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 13px;">
                <thead>
                    <tr>
                        <th style="padding: 11px 12px; text-align: center; font-size: 12.5px; font-weight: 700; color: #1e1b4b; background-color: #dcd3fa; border-bottom: 1px solid #c4b5fd; width: 42px;">
                            #
                        </th>
                        ${headerThs}
                    </tr>
                </thead>
                <tbody>
                    ${rowsHtml}
                </tbody>
            </table>
        </div>
    `;
};

/**
 * Generate an Excel (.xlsx) buffer containing all selected candidate details from the table
 */
const generateCandidatesExcelBuffer = async (candidates, selectedColumns, cellOverrides = {}) => {
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'TalentCIO Recruitment';
    workbook.created = new Date();

    const sheet = workbook.addWorksheet('Candidate Summary', {
        views: [{ state: 'frozen', ySplit: 1 }]
    });

    const headers = ['#', ...selectedColumns.map(col => col.label || col.key)];
    const headerRowIndex = 1;

    const headerRow = sheet.addRow(headers);
    headerRow.height = 24;
    headerRow.eachCell((cell, colNumber) => {
        cell.font = { bold: true, size: 11, color: { argb: 'FF1E1B4B' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDCD3FA' } };
        cell.alignment = { vertical: 'middle', horizontal: colNumber === 1 ? 'center' : 'left', wrapText: true };
        cell.border = {
            top: { style: 'thin', color: { argb: 'FFC4B5FD' } },
            bottom: { style: 'thin', color: { argb: 'FFC4B5FD' } },
            left: { style: 'thin', color: { argb: 'FFE2E8F0' } },
            right: { style: 'thin', color: { argb: 'FFE2E8F0' } }
        };
    });

    candidates.forEach((cand, idx) => {
        const rowValues = [
            idx + 1,
            ...selectedColumns.map(col => getResolvedCellValue(cand, col.key, cellOverrides))
        ];
        const row = sheet.addRow(rowValues);
        const bgArgb = idx % 2 === 0 ? 'FFFFFFFF' : 'FFFAF8FF';
        row.height = 22;
        row.eachCell((cell, colNumber) => {
            cell.font = { size: 10.5, bold: colNumber === 2, color: { argb: 'FF1E293B' } };
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bgArgb } };
            cell.alignment = { vertical: 'middle', horizontal: colNumber === 1 ? 'center' : 'left', wrapText: true };
            cell.border = {
                bottom: { style: 'thin', color: { argb: 'FFEDE9FE' } },
                left: { style: 'thin', color: { argb: 'FFF1F5F9' } },
                right: { style: 'thin', color: { argb: 'FFF1F5F9' } }
            };
        });
    });

    // Auto-fit column widths based on content
    sheet.columns.forEach((column, idx) => {
        if (idx === 0) {
            column.width = 6;
            return;
        }
        let maxLen = String(headers[idx] || '').length;
        for (let r = headerRowIndex + 1; r <= sheet.rowCount; r++) {
            const val = String(sheet.getRow(r).getCell(idx + 1).value || '');
            const longestLine = val.split('\n').reduce((m, line) => Math.max(m, line.length), 0);
            if (longestLine > maxLen) maxLen = longestLine;
        }
        column.width = Math.min(Math.max(maxLen + 5, 14), 45);
    });

    const buffer = await workbook.xlsx.writeBuffer();
    return Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
};

/**
 * Backward compatibility single-candidate 2-column table
 */
const generateCandidateDetailsHtmlTable = (selectedFields) => {
    if (!Array.isArray(selectedFields) || selectedFields.length === 0) {
        return '';
    }

    const rowsHtml = selectedFields.map((field, idx) => {
        const bgColor = idx % 2 === 0 ? '#ffffff' : '#f8fafc';
        const label = String(field.label || field.key || '').trim();
        const value = String(field.value !== undefined && field.value !== null && field.value !== '' ? field.value : '—').trim();

        return `
            <tr style="background-color: ${bgColor}; border-bottom: 1px solid #e2e8f0;">
                <td style="padding: 10px 14px; font-weight: 600; color: #334155; font-size: 13px; width: 38%; vertical-align: top; border-right: 1px solid #e2e8f0;">
                    ${label}
                </td>
                <td style="padding: 10px 14px; color: #0f172a; font-size: 13px; vertical-align: top;">
                    ${value.replace(/\n/g, '<br/>')}
                </td>
            </tr>
        `;
    }).join('');

    return `
        <table style="width: 100%; max-width: 640px; border-collapse: collapse; margin: 18px 0; border: 1px solid #cbd5e1; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
            <thead>
                <tr style="background-color: #0f172a; color: #ffffff;">
                    <th style="padding: 11px 14px; text-align: left; font-size: 13px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; width: 38%;">Candidate Detail</th>
                    <th style="padding: 11px 14px; text-align: left; font-size: 13px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em;">Information</th>
                </tr>
            </thead>
            <tbody>
                ${rowsHtml}
            </tbody>
        </table>
    `;
};

/**
 * Parse recipient strings (handles comma/semicolon/newline-delimited emails)
 */
const parseEmailList = (input) => {
    if (!input) return [];
    if (Array.isArray(input)) {
        return input.map(e => String(e).trim()).filter(e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
    }
    return String(input)
        .split(/[,;\n\r]+/)
        .map(e => e.trim())
        .filter(e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
};

/**
 * Share Candidate Details with Client via Email (Phase 1 & Phase 2)
 * Supports single candidate or multiple candidates formatted as an Excel-type table
 */
const shareCandidateWithClient = async (req, res) => {
    try {
        const {
            to,
            cc,
            bcc,
            subject,
            emailBodyIntro,
            emailBodyOutro,
            customHtmlBody,
            selectedFields: rawSelectedFields,
            cellOverrides: rawCellOverrides,
            emailAccountId,
            candidateIds: rawCandidateIds
        } = req.body;

        // Resolve candidate IDs from body or params
        let targetCandidateIds = [];
        if (rawCandidateIds) {
            try {
                const parsed = typeof rawCandidateIds === 'string' ? JSON.parse(rawCandidateIds) : rawCandidateIds;
                if (Array.isArray(parsed)) targetCandidateIds = parsed.filter(Boolean);
            } catch (e) { }
        }
        if (targetCandidateIds.length === 0) {
            const singleId = req.params.id || req.params.candidateId;
            if (singleId && singleId !== 'share-with-client') {
                targetCandidateIds = [singleId];
            }
        }

        if (targetCandidateIds.length === 0) {
            return res.status(400).json({ message: 'At least one candidate must be selected to share with client.' });
        }

        const effectiveCompanyId = req.companyId || req.user?.companyId;

        const candidates = await Candidate.find({ _id: { $in: targetCandidateIds }, isDeleted: { $ne: true } })
            .populate('hiringRequestId')
            .populate('uploadedBy', 'firstName lastName email');

        if (!candidates || candidates.length === 0) {
            return res.status(404).json({ message: 'No candidates found for the specified IDs.' });
        }

        const firstCandidate = candidates[0];
        const candidateCompanyId = firstCandidate.companyId || effectiveCompanyId;

        // 2. Validate Recipients
        const toEmails = parseEmailList(to);
        if (toEmails.length === 0) {
            return res.status(400).json({ message: 'A valid client recipient email address (To) is required.' });
        }

        const ccEmails = parseEmailList(cc);
        const bccEmails = parseEmailList(bcc);

        const defaultSubject = candidates.length === 1
            ? `Candidate Profile – ${firstCandidate.candidateName}`
            : `Candidate Profiles (${candidates.length}) – ${firstCandidate.hiringRequestId?.roleDetails?.title || 'Open Position'}`;

        const emailSubject = String(subject || defaultSubject).trim();
        if (!emailSubject) {
            return res.status(400).json({ message: 'Email subject is required.' });
        }

        // Parse selected fields
        let selectedFields = [];
        try {
            selectedFields = typeof rawSelectedFields === 'string' ? JSON.parse(rawSelectedFields) : (rawSelectedFields || []);
        } catch (e) {
            selectedFields = [];
        }

        if (!Array.isArray(selectedFields) || selectedFields.length === 0) {
            return res.status(400).json({ message: 'Please select at least one candidate detail to share with the client.' });
        }

        let cellOverrides = {};
        if (rawCellOverrides) {
            try {
                const parsedOverrides = typeof rawCellOverrides === 'string'
                    ? JSON.parse(rawCellOverrides)
                    : rawCellOverrides;
                if (parsedOverrides && typeof parsedOverrides === 'object' && !Array.isArray(parsedOverrides)) {
                    cellOverrides = parsedOverrides;
                }
            } catch {
                cellOverrides = {};
            }
        }

        // 3. Attachment validation
        const files = req.files || [];
        const rawTotalBytes = files.reduce((sum, f) => sum + (f.size || 0), 0);
        const MAX_BYTES = 25 * 1024 * 1024; // 25 MB

        const estimatedEncodedBytes = Math.ceil(rawTotalBytes * 1.37);
        if (rawTotalBytes > MAX_BYTES || estimatedEncodedBytes > MAX_BYTES) {
            return res.status(400).json({
                message: 'The total attachment size exceeds 25 MB. Gmail and other email providers may reject this email due to attachment encoding overhead. Please remove some files before sending.'
            });
        }

        const allowedExts = ['pdf', 'zip', 'doc', 'docx'];
        for (const file of files) {
            const ext = (file.originalname || '').split('.').pop().toLowerCase();
            if (!allowedExts.includes(ext)) {
                return res.status(400).json({
                    message: `File "${file.originalname}" has an unsupported format (.${ext}). Only PDF, ZIP, and Word (.doc, .docx) files are supported.`
                });
            }
        }

        // 4. Construct Styled Email Body & Excel Sheet Attachment
        const hiringRequestObj = firstCandidate.hiringRequestId;
        const positionTitle = hiringRequestObj?.roleDetails?.title || hiringRequestObj?.positionName || 'Open Position';
        const reqCode = hiringRequestObj?.requestId || '';
        const summaryStats = buildPositionSummaryStats(candidates, hiringRequestObj);

        const excelTableHtml = generateCandidatesExcelHtmlTable(candidates, selectedFields, cellOverrides);

        const introHtml = emailBodyIntro
            ? `<p style="margin: 0 0 14px; white-space: pre-wrap;">${escapeHtml(emailBodyIntro).replace(/\n/g, '<br/>')}</p>`
            : `<p style="margin: 0 0 12px;">Dear Team,</p>
               <p style="margin: 0 0 10px;">As discussed, please find below the shortlisted candidate${candidates.length > 1 ? 's' : ''} for the <strong>${escapeHtml(positionTitle)}</strong> position${reqCode ? ` (Req ID: ${escapeHtml(reqCode)})` : ''}.</p>
               <p style="margin: 0 0 16px;">We are sharing the detailed summary for your review, along with the candidate CVs and an Excel sheet with complete information.</p>`;

        const positionBannerHtml = `
            <div style="background: linear-gradient(90deg, #f3efff 0%, #f8f6ff 100%); background-color: #f3efff; border: 1px solid #e4dcfb; border-radius: 12px; padding: 14px 18px; margin: 14px 0 18px;">
                <table style="width: 100%; border-collapse: collapse;">
                    <tr>
                        <td style="width: 48px; vertical-align: middle;">
                            <div style="width: 38px; height: 38px; line-height: 38px; text-align: center; border-radius: 50%; background-color: #ede9fe; color: #6d28d9; font-size: 18px; font-weight: 700;">👥</div>
                        </td>
                        <td style="vertical-align: middle;">
                            <div style="font-size: 15px; font-weight: 700; color: #1e1b4b; margin-bottom: 4px;">
                                Position: <span style="color: #5b21b6;">${escapeHtml(positionTitle)}</span>
                            </div>
                            <div style="font-size: 12.5px; color: #475569;">
                                <span style="margin-right: 18px;">💼 ${summaryStats.count} Candidate${summaryStats.count === 1 ? '' : 's'}</span>
                                <span style="margin-right: 18px;">📅 ${escapeHtml(summaryStats.expLabel)}</span>
                                <span style="margin-right: 18px;">📍 ${escapeHtml(summaryStats.topLoc)}</span>
                                <span>⚡ ${escapeHtml(summaryStats.availLabel)}</span>
                            </div>
                        </td>
                    </tr>
                </table>
            </div>
        `;

        const outroHtml = emailBodyOutro
            ? `<p style="margin: 18px 0 0; white-space: pre-wrap;">${escapeHtml(emailBodyOutro).replace(/\n/g, '<br/>')}</p>`
            : `<p style="margin: 18px 0 12px;">Kindly review the profiles and let us know your feedback or the next steps.</p>
               <p style="margin: 0; color: #334155;">Regards,<br/><strong style="color: #5b21b6;">TalentCIO Recruitment Team</strong></p>`;

        const fullHtml = `
            <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; font-size: 14px; line-height: 1.6; color: #1e293b; max-width: 960px; padding: 6px 0;">
                ${introHtml}
                ${positionBannerHtml}
                <div style="font-size: 16px; font-weight: 700; color: #0f172a; margin: 16px 0 8px;">Candidate Summary</div>
                ${excelTableHtml}
                ${outroHtml}
            </div>
        `;

        // 5. Prepare attachments (uploaded CVs + optional auto-generated Candidate Details Excel sheet)
        const shouldAttachExcel = String(req.body?.attachExcel ?? 'true').toLowerCase() !== 'false';
        let excelBuffer = null;
        let excelFileName = '';
        const excelMimeType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

        if (shouldAttachExcel) {
            excelBuffer = await generateCandidatesExcelBuffer(candidates, selectedFields, cellOverrides);
            const safeReqSlug = String(reqCode || positionTitle || 'Candidates').replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '');
            excelFileName = `Candidate_Details_${safeReqSlug || 'Summary'}.xlsx`;
        }

        const emailAttachments = [
            ...files.map(file => ({
                filename: file.originalname,
                content: file.buffer,
                contentType: file.mimetype
            })),
            ...(shouldAttachExcel && excelBuffer ? [{
                filename: excelFileName,
                content: excelBuffer,
                contentType: excelMimeType
            }] : [])
        ];

        const loggedAttachments = [
            ...files.map(file => ({
                filename: file.originalname,
                url: '',
                path: '',
                contentType: file.mimetype,
                size: file.size
            })),
            ...(shouldAttachExcel && excelBuffer ? [{
                filename: excelFileName,
                url: '',
                path: '',
                contentType: excelMimeType,
                size: excelBuffer.length
            }] : [])
        ];

        // 6. Send Email via Company Email Service (brandEmail: false -> NO LOGO / clean normal body)
        const sendSuccess = await sendEmailForCompany({
            companyId: candidateCompanyId,
            emailAccountId: (emailAccountId && emailAccountId !== 'platform') ? emailAccountId : undefined,
            to: toEmails.join(', '),
            cc: ccEmails.length > 0 ? ccEmails.join(', ') : undefined,
            bcc: bccEmails.length > 0 ? bccEmails.join(', ') : undefined,
            subject: emailSubject,
            html: fullHtml,
            attachments: emailAttachments,
            brandEmail: false, // NO LOGO BANNER - Clean normal body format
            throwOnError: true
        });

        if (!sendSuccess) {
            return res.status(500).json({ message: 'Email service was unable to send the email. Please check your sender account settings.' });
        }

        // 7. Update Candidate Records
        const sharedCandidateIds = candidates.map(c => c._id);
        const candidateEmailsStr = candidates.map(c => c.email).filter(Boolean).join(', ');

        await Candidate.updateMany(
            { _id: { $in: sharedCandidateIds } },
            {
                $set: {
                    profileShared: true,
                    lastMailDetails: {
                        sentAt: new Date(),
                        subject: emailSubject,
                        htmlBody: fullHtml,
                        senderEmail: req.user?.email || '',
                        candidateEmail: candidateEmailsStr,
                        cc: ccEmails.join(', '),
                        bcc: bccEmails.join(', '),
                        interviewers: []
                    }
                }
            }
        );

        // 8. Resolve Sender Details for Logging
        let emailAccountLabel = 'TalentCIO Platform';
        let fromAddress = process.env.EMAIL_FROM || 'no-reply@talentcio.in';
        let fromName = 'Talent Acquisition Team';

        try {
            const emailSettings = await getCompanyEmailSettings(candidateCompanyId);
            const selection = pickEmailAccount(emailSettings, emailAccountId);
            if (selection.mode === 'account' && selection.account) {
                emailAccountLabel = selection.account.name || selection.account.fromAddress || 'Custom Sender';
                fromAddress = selection.account.fromAddress || fromAddress;
                fromName = selection.account.fromName || fromName;
            }
        } catch { }

        // 9. Create TAEmailLog Entry
        const hiringRequest = firstCandidate.hiringRequestId;
        const hiringRequestTitle = hiringRequest?.roleDetails?.title || hiringRequest?.positionName || 'Requisition';
        const candidateNames = candidates.map(c => c.candidateName).join(', ');

        const emailLog = new TAEmailLog({
            companyId: candidateCompanyId,
            recipientType: 'client',
            sentBy: req.user?._id,
            senderEmail: fromAddress,
            senderName: fromName,
            fromAddress,
            fromName,
            emailAccountId: emailAccountId || 'platform',
            emailAccountLabel,
            hiringRequestId: firstCandidate.hiringRequestId?._id || firstCandidate.hiringRequestId,
            hiringRequestTitle,
            candidateId: firstCandidate._id,
            recipientName: firstCandidate.hiringRequestId?.client || 'Client',
            recipientEmail: toEmails[0],
            cc: ccEmails.join(', '),
            bcc: bccEmails.join(', '),
            templateName: 'Share Candidate Profile with Client (Excel Table)',
            subject: emailSubject,
            body: fullHtml,
            status: 'Sent',
            attachments: loggedAttachments,
            sentAt: new Date()
        });
        await emailLog.save();

        // 10. Audit Log
        try {
            await HRRAuditLog.create({
                hiringRequestId: firstCandidate.hiringRequestId?._id || firstCandidate.hiringRequestId,
                companyId: candidateCompanyId,
                action: 'CANDIDATE_SHARED_WITH_CLIENT',
                performedBy: req.user?._id,
                resourceType: 'Candidate',
                resourceId: firstCandidate._id,
                candidateId: firstCandidate._id,
                details: {
                    to: toEmails,
                    cc: ccEmails,
                    bcc: bccEmails,
                    subject: emailSubject,
                    candidateCount: candidates.length,
                    candidateNames,
                    fieldsShared: selectedFields.map(f => f.label || f.key),
                    attachmentsCount: files.length,
                    logId: emailLog._id
                }
            });
        } catch (auditErr) {
            console.warn('Failed to record HRRAuditLog for sharing candidate:', auditErr.message);
        }

        // Asynchronously upload attachments (including generated Excel if enabled) to Cloudinary for archival
        const archivalBuffers = [
            ...files.map(file => ({ buffer: file.buffer, filename: file.originalname })),
            ...(shouldAttachExcel && excelBuffer ? [{ buffer: excelBuffer, filename: excelFileName }] : [])
        ];
        if (archivalBuffers.length > 0) {
            setImmediate(async () => {
                for (const item of archivalBuffers) {
                    try {
                        const cloudUrl = await uploadBufferToCloudinary(item.buffer, item.filename, 'client_share_attachments');
                        if (cloudUrl) {
                            await TAEmailLog.updateOne(
                                { _id: emailLog._id, 'attachments.filename': item.filename },
                                { $set: { 'attachments.$.url': cloudUrl, 'attachments.$.path': cloudUrl } }
                            ).catch(() => { });
                        }
                    } catch (err) {
                        // Background archival error ignored
                    }
                }
            });
        }

        return res.status(200).json({
            success: true,
            message: `Profile details for ${candidates.length} candidate${candidates.length > 1 ? 's' : ''} successfully shared with ${toEmails.join(', ')}`,
            candidateCount: candidates.length,
            emailLogId: emailLog._id
        });

    } catch (error) {
        console.error('Error sharing candidate details with client:', error);
        return res.status(500).json({
            message: error.message || 'Failed to share candidate details with client.',
            error: error.message
        });
    }
};

module.exports = {
    shareCandidateAttachmentUpload,
    shareCandidateWithClient,
    isCandidateInPhase2,
    generateCandidateDetailsHtmlTable
};
