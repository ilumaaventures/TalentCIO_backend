const axios = require('axios');
const SequenceCounter = require('../../workflow/sequenceCounter.model');
const AtsPosition = require('../models/atsPosition.model');
const AtsCandidate = require('../models/atsCandidate.model');
const AtsBucket = require('../models/atsBucket.model');
const LegacyCandidate = require('../../talent-acquisition/model/candidate.model');
const { syncLegacyCandidatesIntoAts } = require('./position.controller');
const { screenCandidateAgainstPosition } = require('../services/resumeScreeningAi.service');
const { notifyUsers } = require('../services/recruitmentNotification.service');
const { recordAtsActivity } = require('../utils/atsAudit');
const { normalizePhoneDigits } = require('../utils/documentTextExtractor');

const ensurePositionBucket = async (companyId, position, actorUserId) => {
    let bucket = await AtsBucket.findOne({ companyId, positionId: position._id });
    if (!bucket) {
        const seq = await SequenceCounter.getNextSequence(companyId, 'ATS_BUCKET');
        const bucketCode = `BK-${String(seq).padStart(4, '0')}`;
        bucket = await AtsBucket.create({
            companyId,
            positionId: position._id,
            bucketCode,
            title: `${position.title} – Shortlisted`,
            createdBy: actorUserId || position.positionOwnerId
        });
        position.bucketId = bucket._id;
        position.bucketCode = bucketCode;
        await position.save();
    }
    return bucket;
};

const getReviewQueue = async (req, res) => {
    try {
        const position = req.atsPosition;
        const {
            search = '',
            status = 'All',
            starRating = '',
            submittedBy = '',
            sort = 'match_desc'
        } = req.query;

        const baseFilter = { companyId: req.companyId, positionId: position._id };

        if (position.sourceHiringRequestId) {
            const bucket = await ensurePositionBucket(req.companyId, position, req.atsActor.userId);
            await syncLegacyCandidatesIntoAts({
                companyId: req.companyId,
                hr: { _id: position.sourceHiringRequestId },
                position,
                bucket,
                actorUserId: req.atsActor.userId
            });
        }

        // Vendors/recruiters without full scope see only their own submissions unless owner/manager
        if (req.atsActor.isVendor && !req.isManagerOrAdmin && !req.isPositionOwner) {
            baseFilter.submittedByVendorId = req.atsActor.vendorAccessId;
        }

        const allForCounts = await AtsCandidate.find(baseFilter)
            .select('reviewDecision atsStatus isInApprovedBucket aiScreening.starRating submittedByName submittedByCode')
            .lean();

        const counts = {
            total: allForCounts.length,
            pending: 0,
            approved: 0,
            inBucket: 0,
            rejected: 0,
            onHold: 0,
            infoRequested: 0
        };
        const ratingSummary = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };

        allForCounts.forEach((c) => {
            if (c.reviewDecision === 'Pending') counts.pending += 1;
            else if (c.reviewDecision === 'Approved') counts.approved += 1;
            else if (c.reviewDecision === 'Rejected') counts.rejected += 1;
            else if (c.reviewDecision === 'On Hold') counts.onHold += 1;
            else if (c.reviewDecision === 'Info Requested') counts.infoRequested += 1;
            if (c.isInApprovedBucket) counts.inBucket += 1;

            const stars = Math.round(Number(c.aiScreening?.starRating || 0));
            if (stars >= 1 && stars <= 5) {
                ratingSummary[stars] += 1;
            }
        });

        const queryFilter = { ...baseFilter };
        if (status && status !== 'All') {
            if (['Pending', 'Approved', 'Rejected', 'On Hold', 'Info Requested'].includes(status)) {
                queryFilter.reviewDecision = status;
            } else {
                queryFilter.atsStatus = status;
            }
        }
        if (starRating && Number(starRating) >= 1 && Number(starRating) <= 5) {
            const target = Number(starRating);
            queryFilter['aiScreening.starRating'] = { $gte: target - 0.5, $lt: target + 0.5 };
        }
        if (submittedBy) {
            queryFilter.submittedByName = submittedBy;
        }
        if (search) {
            const safe = String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            queryFilter.$or = [
                { candidateName: { $regex: safe, $options: 'i' } },
                { email: { $regex: safe, $options: 'i' } },
                { primarySkills: { $regex: safe, $options: 'i' } },
                { currentLocation: { $regex: safe, $options: 'i' } },
                { submittedByName: { $regex: safe, $options: 'i' } }
            ];
        }

        let sortSpec = { 'aiScreening.matchScore': -1, submittedAt: -1 };
        if (sort === 'newest') sortSpec = { submittedAt: -1 };
        else if (sort === 'oldest') sortSpec = { submittedAt: 1 };
        else if (sort === 'exp_desc') sortSpec = { totalExperience: -1 };
        else if (sort === 'name_asc') sortSpec = { candidateName: 1 };

        const candidates = await AtsCandidate.find(queryFilter)
            .select('-resumeRawText')
            .sort(sortSpec)
            .lean();

        const sourceTaIds = candidates.map((c) => c.sourceTaCandidateId).filter(Boolean);
        const roundNameSet = new Set();
        if (position.sourceHiringRequestId) {
            const { HiringRequest } = require('../../talent-acquisition/model/hiringRequest.model');
            const hrDoc = await HiringRequest.findById(position.sourceHiringRequestId)
                .populate('interviewWorkflowId', 'rounds')
                .select('interviewWorkflowId')
                .lean();
            (hrDoc?.interviewWorkflowId?.rounds || []).forEach((r) => {
                if (r?.levelName) roundNameSet.add(r.levelName);
            });
        }
        if (sourceTaIds.length) {
            const LegacyCandidate = require('../../talent-acquisition/model/candidate.model');
            const legacyRows = await LegacyCandidate.find({ _id: { $in: sourceTaIds } })
                .select('status source interviewRounds')
                .lean();
            const legacyMap = new Map(legacyRows.map((r) => [String(r._id), r]));
            candidates.forEach((c) => {
                const row = c.sourceTaCandidateId ? legacyMap.get(String(c.sourceTaCandidateId)) : null;
                if (row) {
                    c.taStatus = row.status || '';
                    if (!c.source && row.source) c.source = row.source;
                    c.taInterviewRounds = (row.interviewRounds || []).map((r) => {
                        if (r?.levelName) roundNameSet.add(r.levelName);
                        return { levelName: r.levelName, status: r.status };
                    });
                }
            });
        }

        const positionDoc = await AtsPosition.findById(position._id)
            .populate('positionOwnerId', 'firstName lastName email')
            .lean();

        return res.json({
            position: positionDoc,
            counts,
            ratingSummary,
            interviewRounds: [...roundNameSet],
            candidates
        });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to load review queue' });
    }
};

const runAiScreeningForPosition = async (req, res) => {
    try {
        const position = req.atsPosition;
        const { candidateIds = [] } = req.body || {};

        const filter = { companyId: req.companyId, positionId: position._id };
        if (Array.isArray(candidateIds) && candidateIds.length) {
            filter._id = { $in: candidateIds };
        }

        const candidates = await AtsCandidate.find(filter);
        const updated = [];

        for (const cand of candidates) {
            cand.aiScreening = await screenCandidateAgainstPosition({
                companyId: req.companyId,
                candidate: cand,
                position
            });
            await cand.save();
            updated.push({
                _id: cand._id,
                aiScreening: cand.aiScreening
            });
        }

        await recordAtsActivity({
            companyId: req.companyId,
            positionId: position._id,
            action: 'AI_SCREENING_EXECUTED',
            description: `Ran AI screening across ${updated.length} candidate(s) for ${position.positionCode}`,
            actor: req.atsActor,
            metadata: { count: updated.length }
        });

        return res.json({
            screenedCount: updated.length,
            results: updated
        });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to run AI screening' });
    }
};

const executeCandidateReviewAction = async ({
    companyId,
    actor,
    position,
    candidate,
    bucket,
    action,
    comment = '',
    message = '',
    io = null
}) => {
    const prevStatus = candidate.atsStatus;
    const now = new Date();

    if (action === 'approve') {
        candidate.reviewDecision = 'Approved';
        candidate.atsStatus = 'Approved';
    } else if (action === 'reject') {
        candidate.reviewDecision = 'Rejected';
        candidate.atsStatus = 'Rejected';
        candidate.isInApprovedBucket = false;
        await AtsBucket.updateOne(
            { _id: bucket._id },
            { $pull: { candidateIds: candidate._id } }
        );
    } else if (action === 'hold') {
        candidate.reviewDecision = 'On Hold';
        candidate.atsStatus = 'On Hold';
        candidate.isInApprovedBucket = false;
    } else if (action === 'request_info') {
        candidate.reviewDecision = 'Info Requested';
        candidate.atsStatus = 'Under Review';
        candidate.infoRequestedMessage = String(message || comment || 'Additional candidate details requested').trim();
    } else if (action === 'under_review') {
        candidate.reviewDecision = 'Pending';
        candidate.atsStatus = 'Under Review';
    }

    candidate.reviewedByUserId = actor.userId || null;
    candidate.reviewedByName = actor.name;
    candidate.reviewedAt = now;

    const noteText = String(comment || message || '').trim();
    if (noteText) {
        candidate.reviewComments.push({
            text: noteText,
            commentType: action === 'request_info' ? 'info_request' : 'screening_note',
            authorName: actor.name,
            authorRole: actor.atsRole,
            authorUserId: actor.userId || null,
            createdAt: now
        });
    }

    candidate.statusHistory.push({
        status: candidate.atsStatus,
        previousStatus: prevStatus,
        changedByName: actor.name,
        changedByRole: actor.atsRole,
        changedByUserId: actor.userId || null,
        comment: noteText || `Review action: ${action}`,
        changedAt: now
    });

    await candidate.save();

    if (candidate.sourceTaCandidateId && ['approve', 'reject', 'hold'].includes(action)) {
        const taUpdate = action === 'approve'
            ? { decision: 'Shortlisted', profileShared: true }
            : (action === 'reject' ? { decision: 'Rejected' } : { decision: 'On Hold' });
        if (action === 'reject' && noteText) {
            taUpdate.remark = noteText;
        }
        await LegacyCandidate.updateOne(
            { _id: candidate.sourceTaCandidateId, isDeleted: { $ne: true } },
            { $set: taUpdate }
        );
    }

    await recordAtsActivity({
        companyId,
        positionId: position._id,
        candidateId: candidate._id,
        action: `CANDIDATE_${action.toUpperCase()}`,
        description: `${actor.name} marked ${candidate.candidateName} as ${candidate.atsStatus}`,
        actor,
        metadata: { prevStatus, nextStatus: candidate.atsStatus, note: noteText }
    });

    const externalEmails = [];
    if (candidate.submittedByVendorId) {
        const AtsVendorAccess = require('../models/atsVendorAccess.model');
        const vendor = await AtsVendorAccess.findById(candidate.submittedByVendorId).select('email name').lean();
        if (vendor?.email) {
            externalEmails.push({ email: vendor.email, name: vendor.name, link: '/recruitment/vendor-portal' });
        }
    }

    const internalUserIds = [];
    if (candidate.submittedByUserId && String(candidate.submittedByUserId) !== String(actor.userId || '')) {
        internalUserIds.push(candidate.submittedByUserId);
    }
    if (action === 'approve' && position.positionOwnerId && String(position.positionOwnerId) !== String(actor.userId || '')) {
        internalUserIds.push(position.positionOwnerId);
    }

    if (internalUserIds.length || externalEmails.length) {
        await notifyUsers({
            io,
            companyId,
            userIds: internalUserIds,
            externalEmails,
            title: `Resume ${candidate.atsStatus}: ${candidate.candidateName}`,
            message: `${candidate.candidateName} for ${position.title} (${position.positionCode}) was marked as ${candidate.atsStatus}.${noteText ? ` Note: ${noteText}` : ''}`,
            type: action === 'approve' ? 'Success' : (action === 'reject' ? 'Warning' : 'Info'),
            link: `/recruitment/positions/${position._id}/review`,
            eventKey: action === 'approve' ? 'ta_candidate_approved' : 'ta_resume_reviewed',
            sendEmail: false
        });
    }
};

const applyReviewAction = async (req, res) => {
    try {
        const { candidateId } = req.params;
        const { action, comment = '', message = '' } = req.body || {};
        const validActions = ['approve', 'reject', 'hold', 'request_info', 'under_review'];

        if (!validActions.includes(action)) {
            return res.status(400).json({ message: 'Invalid review action' });
        }

        const candidate = await AtsCandidate.findOne({ _id: candidateId, companyId: req.companyId });
        if (!candidate) {
            return res.status(404).json({ message: 'Candidate not found' });
        }

        const position = await AtsPosition.findOne({ _id: candidate.positionId, companyId: req.companyId });
        if (!position) {
            return res.status(404).json({ message: 'Position not found' });
        }

        const actor = req.atsActor;
        const isAllowed = ['super_admin', 'recruitment_manager'].includes(actor.atsRole)
            || (actor.userId && String(position.positionOwnerId) === String(actor.userId));
        if (!isAllowed) {
            return res.status(403).json({ message: 'Only the Position Owner, Recruitment Manager, or Super Admin can approve/reject resumes' });
        }

        const bucket = await ensurePositionBucket(req.companyId, position, actor.userId);
        await executeCandidateReviewAction({
            companyId: req.companyId,
            actor,
            position,
            candidate,
            bucket,
            action,
            comment,
            message,
            io: req.app.get('io')
        });

        const resultObj = candidate.toObject();
        delete resultObj.resumeRawText;
        return res.json({ candidate: resultObj, bucketCode: bucket.bucketCode });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to apply review action' });
    }
};

const bulkReviewAction = async (req, res) => {
    try {
        const position = req.atsPosition;
        const { candidateIds = [], action = 'approve', comment = '', reasons = {} } = req.body || {};
        const validActions = ['approve', 'reject', 'hold'];

        if (!validActions.includes(action)) {
            return res.status(400).json({ message: 'Invalid bulk review action' });
        }
        if (!Array.isArray(candidateIds) || candidateIds.length === 0) {
            return res.status(400).json({ message: 'Select at least one candidate' });
        }

        const actor = req.atsActor;
        const candidates = await AtsCandidate.find({
            _id: { $in: candidateIds },
            companyId: req.companyId,
            positionId: position._id
        });

        if (!candidates.length) {
            return res.status(404).json({ message: 'No matching candidates found for this position' });
        }

        const bucket = await ensurePositionBucket(req.companyId, position, actor.userId);
        const io = req.app.get('io');

        for (const candidate of candidates) {
            const candidateComment = (reasons && typeof reasons === 'object' && reasons[String(candidate._id)])
                ? String(reasons[String(candidate._id)]).trim()
                : comment;
            await executeCandidateReviewAction({
                companyId: req.companyId,
                actor,
                position,
                candidate,
                bucket,
                action,
                comment: candidateComment,
                io
            });
        }

        return res.json({
            updatedCount: candidates.length,
            action,
            bucketCode: bucket.bucketCode
        });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to apply bulk review action' });
    }
};

const addCandidateComment = async (req, res) => {
    try {
        const { candidateId } = req.params;
        const { text, commentType = 'internal_note' } = req.body || {};

        if (!text || !String(text).trim()) {
            return res.status(400).json({ message: 'Comment text is required' });
        }

        const candidate = await AtsCandidate.findOne({ _id: candidateId, companyId: req.companyId });
        if (!candidate) {
            return res.status(404).json({ message: 'Candidate not found' });
        }

        candidate.reviewComments.push({
            text: String(text).trim(),
            commentType,
            authorName: req.atsActor.name,
            authorRole: req.atsActor.atsRole,
            authorUserId: req.atsActor.userId || null,
            createdAt: new Date()
        });
        await candidate.save();

        return res.status(201).json({ reviewComments: candidate.reviewComments });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to add comment' });
    }
};

const updateCandidateDetails = async (req, res) => {
    try {
        const { candidateId } = req.params;
        const body = req.body || {};
        const candidate = await AtsCandidate.findOne({ _id: candidateId, companyId: req.companyId });
        if (!candidate) {
            return res.status(404).json({ message: 'Candidate not found' });
        }

        const editableFields = [
            'candidateName', 'email', 'phone', 'currentCompany', 'currentDesignation',
            'currentCTC', 'expectedCTC', 'education', 'currentLocation',
            'preferredLocation', 'noticePeriod', 'availabilityLabel'
        ];
        editableFields.forEach((f) => {
            if (body[f] !== undefined) candidate[f] = body[f];
        });

        if (body.phone !== undefined) candidate.normalizedMobile = normalizePhoneDigits(body.phone);
        if (body.totalExperience !== undefined) candidate.totalExperience = Number(body.totalExperience || 0);
        if (body.relevantExperience !== undefined) candidate.relevantExperience = Number(body.relevantExperience || 0);
        if (body.primarySkills !== undefined) {
            candidate.primarySkills = Array.isArray(body.primarySkills)
                ? body.primarySkills
                : String(body.primarySkills).split(',').map((s) => s.trim()).filter(Boolean);
        }

        await candidate.save();
        const obj = candidate.toObject();
        delete obj.resumeRawText;
        return res.json({ candidate: obj });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to update candidate' });
    }
};

const proxyCandidateResume = async (req, res) => {
    try {
        const { candidateId } = req.params;
        const candidate = await AtsCandidate.findOne({ _id: candidateId, companyId: req.companyId })
            .select('resumeUrl resumeFileName resumeMimeType')
            .lean();

        if (!candidate?.resumeUrl) {
            return res.status(404).json({ message: 'Resume file not found' });
        }

        const resp = await axios.get(candidate.resumeUrl, { responseType: 'arraybuffer', timeout: 20000 });
        const ext = String(candidate.resumeFileName || candidate.resumeUrl).split('.').pop().toLowerCase();
        let contentType = candidate.resumeMimeType || resp.headers['content-type'] || 'application/octet-stream';
        if (ext === 'pdf') contentType = 'application/pdf';
        else if (ext === 'docx') contentType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
        else if (ext === 'doc') contentType = 'application/msword';

        res.setHeader('Content-Type', contentType);
        res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(candidate.resumeFileName || `resume.${ext || 'pdf'}`)}"`);
        return res.send(Buffer.from(resp.data));
    } catch (error) {
        return res.status(502).json({ message: 'Unable to fetch resume file for preview' });
    }
};

module.exports = {
    ensurePositionBucket,
    getReviewQueue,
    runAiScreeningForPosition,
    applyReviewAction,
    bulkReviewAction,
    addCandidateComment,
    updateCandidateDetails,
    proxyCandidateResume
};
