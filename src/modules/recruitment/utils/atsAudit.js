const AtsActivityLog = require('../models/atsActivityLog.model');

const recordAtsActivity = async ({
    companyId,
    positionId = null,
    candidateId = null,
    submissionId = null,
    assignmentId = null,
    action,
    description = '',
    actor = null,
    metadata = {}
}) => {
    if (!companyId || !action) return null;
    try {
        return await AtsActivityLog.create({
            companyId,
            positionId,
            candidateId,
            submissionId,
            assignmentId,
            action,
            description,
            actorType: actor?.actorType || (actor?.isVendor ? 'vendor' : 'user'),
            actorUserId: actor?.userId || null,
            actorVendorId: actor?.vendorAccessId || null,
            actorName: actor?.name || 'System',
            metadata
        });
    } catch (err) {
        console.warn('[Recruitment] Failed to write AtsActivityLog:', err.message);
        return null;
    }
};

module.exports = { recordAtsActivity };
