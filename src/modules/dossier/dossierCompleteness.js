/**
 * dossierCompleteness.js
 * Pure utility — no DB calls.
 * Inspects an EmployeeProfile document and returns:
 *   { isComplete: boolean, missingSections: string[] }
 */

const MANDATORY_FIELDS = [
    // Personal
    { section: 'Personal Info',      label: 'First Name',              check: (p) => Boolean(p?.personal?.firstName?.trim()) },
    { section: 'Personal Info',      label: 'Last Name',               check: (p) => Boolean(p?.personal?.lastName?.trim()) },
    { section: 'Personal Info',      label: 'Date of Birth',           check: (p) => Boolean(p?.personal?.dob) },
    { section: 'Personal Info',      label: 'Gender',                  check: (p) => Boolean(p?.personal?.gender) },

    // Contact
    { section: 'Contact Details',    label: 'Mobile Number',           check: (p) => Boolean(p?.contact?.mobileNumber?.trim()) },
    { section: 'Contact Details',    label: 'Personal Email',          check: (p) => Boolean(p?.contact?.personalEmail?.trim()) },

    // Employment
    { section: 'Employment Details', label: 'Department',              check: (p) => Boolean(p?.employment?.department?.trim()) },
    { section: 'Employment Details', label: 'Joining Date',            check: (p) => Boolean(p?.employment?.joiningDate) },

    // Identity
    { section: 'Identity Details',   label: 'Aadhaar Card Number',     check: (p) => Boolean(p?.identity?.aadhaarNumber?.trim()) },
    { section: 'Identity Details',   label: 'PAN Card Number',         check: (p) => Boolean(p?.identity?.panNumber?.trim()) },

    // Emergency Contact
    { section: 'Emergency Contact',  label: 'Emergency Contact Name',  check: (p) => Boolean(p?.contact?.emergencyContact?.name?.trim()) },
    { section: 'Emergency Contact',  label: 'Emergency Contact Phone', check: (p) => Boolean(p?.contact?.emergencyContact?.phone?.trim()) },

    // Mandatory Documents (uploaded and not rejected)
    { section: 'Mandatory Documents', label: 'Aadhaar Card (Front)',   check: (p) => p?.documents?.some(d => d?.title?.toLowerCase() === 'aadhaar card (front)' && !d?.isDeleted && d?.verificationStatus !== 'Rejected') },
    { section: 'Mandatory Documents', label: 'Aadhaar Card (Back)',    check: (p) => p?.documents?.some(d => d?.title?.toLowerCase() === 'aadhaar card (back)' && !d?.isDeleted && d?.verificationStatus !== 'Rejected') },
    { section: 'Mandatory Documents', label: 'Pan Card',               check: (p) => p?.documents?.some(d => d?.title?.toLowerCase() === 'pan card' && !d?.isDeleted && d?.verificationStatus !== 'Rejected') },
    { section: 'Mandatory Documents', label: 'Recent Photograph',      check: (p) => p?.documents?.some(d => d?.title?.toLowerCase() === 'recent passport-size photograph' && !d?.isDeleted && d?.verificationStatus !== 'Rejected') },
    { section: 'Mandatory Documents', label: '10th Marksheet / Cert',  check: (p) => p?.documents?.some(d => d?.title?.toLowerCase() === '10th marksheet / certificate' && !d?.isDeleted && d?.verificationStatus !== 'Rejected') },
    { section: 'Mandatory Documents', label: '12th Marksheet / Cert',  check: (p) => p?.documents?.some(d => d?.title?.toLowerCase() === '12th marksheet / certificate' && !d?.isDeleted && d?.verificationStatus !== 'Rejected') },
    { section: 'Mandatory Documents', label: 'Graduation Certificate', check: (p) => p?.documents?.some(d => d?.title?.toLowerCase() === 'graduation marksheet / certificate' && !d?.isDeleted && d?.verificationStatus !== 'Rejected') },
];

const mergeProfileForCompleteness = (profile = {}) => {
    const pending = profile?.pendingUpdates;
    if (!pending || typeof pending !== 'object') return profile;
    return {
        ...profile,
        personal: { ...(profile.personal || {}), ...(pending.personal || {}) },
        contact: {
            ...(profile.contact || {}),
            ...(pending.contact || {}),
            emergencyContact: {
                ...(profile.contact?.emergencyContact || {}),
                ...(pending.contact?.emergencyContact || {})
            }
        },
        employment: { ...(profile.employment || {}), ...(pending.employment || {}) },
        identity: { ...(profile.identity || {}), ...(pending.identity || {}) }
    };
};

/**
 * @param {object} employeeProfile  A plain EmployeeProfile document (lean / toObject)
 * @returns {{ isComplete: boolean, missingSections: string[], missingFields: {section:string, label:string}[] }}
 */
const checkDossierCompleteness = (employeeProfile) => {
    const effectiveProfile = mergeProfileForCompleteness(employeeProfile || {});

    // Check if EIS details form has been submitted/declared for approval (Draft or Rejected -> false)
    const hrisSubmitted = effectiveProfile?.hris?.isDeclared === true ||
                          ['Pending Approval', 'Approved'].includes(effectiveProfile?.hris?.status);

    // Check if any active document is rejected or document submission has changes requested
    const activeDocs = Array.isArray(effectiveProfile?.documents)
        ? effectiveProfile.documents.filter((d) => !d?.isDeleted)
        : [];
    const hasRejectedDocument = activeDocs.some((d) => d?.verificationStatus === 'Rejected') ||
                                effectiveProfile?.documentSubmissionStatus === 'Changes Requested';

    const missingFields = MANDATORY_FIELDS.filter((field) => !field.check(effectiveProfile));

    if (!hrisSubmitted) {
        missingFields.push({
            section: 'Submission Required',
            label: effectiveProfile?.hris?.status === 'Rejected'
                ? 'Resubmit rejected EIS details for approval'
                : 'Submit EIS details for approval'
        });
    }

    if (hasRejectedDocument) {
        missingFields.push({
            section: 'Mandatory Documents',
            label: 'Re-upload rejected document(s)'
        });
    }

    const missingSections = [...new Set(missingFields.map((f) => f.section))];
    return {
        isComplete:      missingFields.length === 0,
        missingSections,
        missingFields:   missingFields.map((f) => ({ section: f.section, label: f.label }))
    };
};

module.exports = { checkDossierCompleteness };
