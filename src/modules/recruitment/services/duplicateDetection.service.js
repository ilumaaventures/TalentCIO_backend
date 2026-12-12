const AtsCandidate = require('../models/atsCandidate.model');
const { normalizePhoneDigits } = require('../utils/documentTextExtractor');

/**
 * Detects duplicate candidates across the same position, other positions, and other vendors/recruiters
 * using email, normalized phone digits, and SHA-256 resume content hash.
 */
const checkCandidateDuplicates = async ({
    companyId,
    positionId,
    email = '',
    phone = '',
    resumeContentHash = '',
    excludeCandidateId = null
}) => {
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanPhone = normalizePhoneDigits(phone);
    const cleanHash = String(resumeContentHash || '').trim();

    const orClauses = [];
    if (cleanEmail) orClauses.push({ email: cleanEmail });
    if (cleanPhone && cleanPhone.length >= 7) orClauses.push({ normalizedMobile: cleanPhone });
    if (cleanHash) orClauses.push({ resumeContentHash: cleanHash });

    if (!orClauses.length) {
        return {
            isDuplicate: false,
            samePositionDuplicate: false,
            crossPositionDuplicate: false,
            crossVendorDuplicate: false,
            matches: [],
            matchedCandidateIds: []
        };
    }

    const query = {
        companyId,
        $or: orClauses
    };
    if (excludeCandidateId) {
        query._id = { $ne: excludeCandidateId };
    }

    const existing = await AtsCandidate.find(query)
        .select('candidateName email phone normalizedMobile resumeContentHash positionId submittedByName submittedByCode submittedByType submittedByVendorId submittedByUserId submittedAt atsStatus reviewDecision')
        .populate('positionId', 'title positionCode status')
        .sort({ submittedAt: -1 })
        .limit(20)
        .lean();

    if (!existing.length) {
        return {
            isDuplicate: false,
            samePositionDuplicate: false,
            crossPositionDuplicate: false,
            crossVendorDuplicate: false,
            matches: [],
            matchedCandidateIds: []
        };
    }

    const targetPosStr = positionId ? String(positionId) : '';
    const matches = existing.map((cand) => {
        const matchedBy = [];
        if (cleanEmail && cand.email === cleanEmail) matchedBy.push('email');
        if (cleanPhone && cand.normalizedMobile === cleanPhone) matchedBy.push('phone');
        if (cleanHash && cand.resumeContentHash === cleanHash) matchedBy.push('resume_content');

        const isSamePosition = Boolean(targetPosStr && cand.positionId && String(cand.positionId._id || cand.positionId) === targetPosStr);

        return {
            candidateId: cand._id,
            candidateName: cand.candidateName,
            email: cand.email,
            phone: cand.phone,
            matchedBy,
            isSamePosition,
            positionId: cand.positionId?._id || cand.positionId,
            positionCode: cand.positionId?.positionCode || '',
            positionTitle: cand.positionId?.title || '',
            submittedByName: cand.submittedByName || 'Unknown',
            submittedByCode: cand.submittedByCode || '',
            submittedByType: cand.submittedByType || '',
            submittedAt: cand.submittedAt,
            atsStatus: cand.atsStatus
        };
    });

    const samePositionDuplicate = matches.some((m) => m.isSamePosition);
    const crossPositionDuplicate = matches.some((m) => !m.isSamePosition);
    const crossVendorDuplicate = matches.some((m) => m.submittedByType === 'external_vendor');

    return {
        isDuplicate: matches.length > 0,
        samePositionDuplicate,
        crossPositionDuplicate,
        crossVendorDuplicate,
        matches,
        matchedCandidateIds: matches.map((m) => m.candidateId)
    };
};

module.exports = { checkCandidateDuplicates };
