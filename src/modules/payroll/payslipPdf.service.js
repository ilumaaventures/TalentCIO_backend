const { uploadBufferToCloudinary } = require('../../config/cloudinary');
const Payroll = require('./payroll.model');
const Company = require('../company/company.model');

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

const sanitizePdfText = (val) => String(val ?? '')
  .replace(/[^\x20-\x7E]/g, ' ')
  .replace(/\\/g, '\\\\')
  .replace(/\(/g, '\\(')
  .replace(/\)/g, '\\)');

const fmtAmount = (num) => {
  const n = Math.round(Number(num) || 0);
  return `INR ${n.toLocaleString('en-IN')}`;
};

const padRow = (label, value, width = 76) => {
  const left = String(label || '').slice(0, width - 18);
  const right = String(value || '');
  const spaces = Math.max(2, width - left.length - right.length);
  return `${left}${' '.repeat(spaces)}${right}`;
};

/**
 * Generates a pure-JS PDF buffer for an employee's monthly payslip.
 */
const buildPayslipPdfBuffer = ({
  payroll,
  company,
  profile,
  lineItems = {}
}) => {
  const snap = payroll.employeeSnapshot || {};
  const monthName = MONTH_NAMES[(Number(payroll.month) || 1) - 1] || 'Current';
  const year = payroll.year || new Date().getFullYear();
  const employeeName = snap.fullName || [snap.firstName, snap.lastName].filter(Boolean).join(' ') || 'Employee';
  const employeeCode = snap.employeeCode || payroll.employeeCode || snap.employeeId || '-';
  const designation = snap.designation || '-';
  const department = snap.department || '-';
  const payDate = payroll.paymentDate
    ? new Date(payroll.paymentDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
    : new Date().toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });

  const companyName = company?.settings?.companyName || company?.name || 'Company';
  const rawAddress = company?.settings?.address || company?.address;
  const companyAddress = typeof rawAddress === 'string'
    ? rawAddress
    : [rawAddress?.line1, rawAddress?.city, rawAddress?.state, rawAddress?.zip].filter(Boolean).join(', ');

  const earningsLineItems = Array.isArray(lineItems.earningsLineItems) ? lineItems.earningsLineItems : [];
  const deductionsLineItems = Array.isArray(lineItems.deductionsLineItems) ? lineItems.deductionsLineItems : [];
  const totalEarnings = Number(payroll.earnings?.totalEarnings || 0) + Number(payroll.variablePay?.totalVariablePay || 0) + Number(payroll.totalReimbursementApproved || 0);
  const totalDeductions = Number(payroll.deductions?.totalDeductions || 0);
  const netSalary = Number(payroll.netSalary || 0);

  const lines = [
    companyName.toUpperCase(),
    ...(companyAddress ? [companyAddress] : []),
    '============================================================================',
    `PAYSLIP FOR ${monthName.toUpperCase()} ${year}`,
    '============================================================================',
    padRow(`Employee Name : ${employeeName}`, `Employee Code : ${employeeCode}`),
    padRow(`Designation   : ${designation}`, `Department    : ${department}`),
    padRow(`Paid Days     : ${payroll.paidDays ?? 30} / ${payroll.workingDays ?? 30}`, `Pay Date      : ${payDate}`),
    `PAN           : ${profile?.identity?.panNumber || '-'}`,
    '----------------------------------------------------------------------------',
    padRow('EARNINGS', 'AMOUNT'),
    '----------------------------------------------------------------------------',
    ...(earningsLineItems.length > 0
      ? earningsLineItems.map(item => padRow(item.name || 'Earning', fmtAmount(item.amount ?? item.monthly)))
      : [padRow('Gross Earnings', fmtAmount(totalEarnings))]),
    '----------------------------------------------------------------------------',
    padRow('Total Earnings (Gross)', fmtAmount(totalEarnings)),
    '',
    '----------------------------------------------------------------------------',
    padRow('DEDUCTIONS', 'AMOUNT'),
    '----------------------------------------------------------------------------',
    ...(deductionsLineItems.length > 0
      ? deductionsLineItems.map(item => padRow(item.name || 'Deduction', fmtAmount(item.amount)))
      : [padRow('No Deductions', fmtAmount(0))]),
    '----------------------------------------------------------------------------',
    padRow('Total Deductions', fmtAmount(totalDeductions)),
    '',
    '============================================================================',
    padRow('NET SALARY PAYABLE', fmtAmount(netSalary)),
    '============================================================================',
    'This is a system-generated payslip.'
  ];

  const pages = [];
  const linesPerPage = 46;
  for (let i = 0; i < lines.length; i += linesPerPage) {
    pages.push(lines.slice(i, i + linesPerPage));
  }
  if (!pages.length) pages.push(['Payslip']);

  const objects = [];
  const addObject = (body) => {
    objects.push(body);
    return objects.length;
  };

  const fontId = addObject('<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>');
  const pageIds = [];
  const pagesPlaceholderId = addObject('');

  for (const pageLines of pages) {
    const streamCommands = ['BT', '/F1 9.5 Tf', '36 756 Td', '14 TL'];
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

  objects[pagesPlaceholderId - 1] = `<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;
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

const deriveLineItemsFromPayroll = (payroll = {}) => {
  const e = payroll.earnings || {};
  const d = payroll.deductions || {};
  const v = payroll.variablePay || {};

  const earningsLineItems = [];
  const pushE = (name, val) => {
    const amt = Number(val) || 0;
    if (amt > 0) earningsLineItems.push({ name, amount: amt });
  };

  pushE('Basic Salary', e.basic);
  pushE('House Rent Allowance (HRA)', e.hra);
  pushE('Flexi Allowance', e.flexiAmount);
  pushE('Broadband Allowance', e.broadband);
  pushE('Petrol / Fuel Allowance', e.petrol);
  pushE('Leave Travel Allowance (LTA)', e.lta);
  pushE('Special Allowance', e.specialAllowance);
  pushE('Conveyance Allowance', e.conveyance);
  pushE('Medical Allowance', e.medicalAllowance);
  pushE('Overtime', e.overtime);
  if (Array.isArray(e.otherEarnings)) {
    e.otherEarnings.forEach(item => pushE(item?.name || 'Other Earning', item?.amount));
  }
  pushE('Joining Bonus', v.joiningBonus);
  pushE('Performance Incentive', v.incentive);
  pushE('Special Bonus', v.specialBonus);
  pushE('Salary Arrears', v.otherAllowanceArrear);
  pushE('Approved Reimbursements', payroll.totalReimbursementApproved);

  const deductionsLineItems = [];
  const pushD = (name, val) => {
    const amt = Number(val) || 0;
    if (amt > 0) deductionsLineItems.push({ name, amount: amt });
  };
  pushD('PF - Employee (EPF)', d.pfEmployee);
  pushD('ESIC Deduction', d.esiEmployee);
  pushD('Professional Tax (PT)', d.professionalTax);
  pushD('Income Tax (TDS)', d.tds);
  pushD('LWF Deduction', d.lwfEmployee);
  pushD('Loan Recovery', d.loanDeduction);
  pushD('Advance Deduction', d.advanceDeduction);
  if (Array.isArray(d.otherDeductions)) {
    d.otherDeductions.forEach(item => pushD(item?.name || 'Other Deduction', item?.amount));
  }

  return { earningsLineItems, deductionsLineItems };
};

const getPayslipDocMeta = (payroll, profile) => {
  const snap = payroll.employeeSnapshot || {};
  const profileUser = profile?.user || {};
  const monthName = MONTH_NAMES[(Number(payroll.month) || 1) - 1] || 'Current';
  const year = payroll.year || new Date().getFullYear();
  const employeeName = (
    snap.fullName ||
    [snap.firstName || profileUser.firstName, snap.lastName || profileUser.lastName].filter(Boolean).join(' ') ||
    'Employee'
  ).trim();
  const title = `Payslip - ${monthName} ${year} - ${employeeName}`;
  const safeEmp = employeeName.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_|_$/g, '') || 'Employee';
  const fileName = `${safeEmp}_${monthName}_${year}_Payslip.pdf`;
  return { title, fileName, monthName, year, employeeName };
};

/**
 * Generates a PDF payslip, uploads it to Cloudinary, and saves it into
 * EmployeeProfile.documents under category "Payslips" (Salary Slips tab).
 */
const syncPayslipPdfToDossier = async ({
  payroll,
  profile,
  company,
  lineItems,
  actorId
}) => {
  if (!payroll || !profile) return null;

  const { title, fileName } = getPayslipDocMeta(payroll, profile);
  const resolvedLineItems = lineItems || deriveLineItemsFromPayroll(payroll);

  const pdfBuffer = buildPayslipPdfBuffer({ payroll, company, profile, lineItems: resolvedLineItems });
  const uploadedUrl = await uploadBufferToCloudinary(pdfBuffer, fileName, 'employee_dossier');

  if (!Array.isArray(profile.documents)) {
    profile.documents = [];
  }

  const existingIdx = profile.documents.findIndex(
    d => !d.isDeleted && d.category === 'Payslips' && (d.title === title || d.fileName === fileName)
  );

  const docEntry = {
    category: 'Payslips',
    title,
    fileName,
    url: uploadedUrl,
    uploadDate: new Date(),
    uploadedBy: actorId || null,
    verificationStatus: 'Verified',
    verifiedBy: actorId || null,
    verifiedAt: new Date()
  };

  if (existingIdx >= 0) {
    Object.assign(profile.documents[existingIdx], docEntry);
  } else {
    profile.documents.push(docEntry);
  }

  profile.markModified('documents');
  return uploadedUrl;
};

/**
 * Ensures any already-paid payroll records for an employee have their PDF payslip
 * saved in EmployeeProfile.documents under category "Payslips".
 */
const ensurePaidPayslipDocuments = async (profile, userId, companyId) => {
  if (!profile || !userId || !companyId) return profile;

  const paidPayrolls = await Payroll.find({
    companyId,
    user: userId,
    status: { $in: ['processed', 'approved', 'paid'] },
    isDeleted: { $ne: true }
  }).lean();

  if (!paidPayrolls.length) return profile;

  const docs = Array.isArray(profile.documents) ? profile.documents : [];
  const missing = paidPayrolls.filter((p) => {
    const { title, fileName } = getPayslipDocMeta(p, profile);
    return !docs.some(
      d => !d.isDeleted && d.category === 'Payslips' && (d.title === title || d.fileName === fileName)
    );
  });

  if (!missing.length) return profile;

  const company = await Company.findById(companyId)
    .select('name address settings.companyName settings.address')
    .lean();

  let updated = false;
  for (const p of missing) {
    try {
      await syncPayslipPdfToDossier({
        payroll: p,
        profile,
        company,
        actorId: null
      });
      updated = true;
    } catch (err) {
      console.warn('[PayslipPdfService] Failed to backfill payslip PDF:', err.message);
    }
  }

  if (updated) {
    await profile.save();
  }

  return profile;
};

module.exports = {
  buildPayslipPdfBuffer,
  syncPayslipPdfToDossier,
  ensurePaidPayslipDocuments
};
