const AtsBucket = require('../models/atsBucket.model');
const AtsPosition = require('../models/atsPosition.model');
const AtsCandidate = require('../models/atsCandidate.model');
const { ensurePositionBucket } = require('./review.controller');
const { recordAtsActivity } = require('../utils/atsAudit');

const summarizeBucketCandidates = (candidates = []) => {
    if (!candidates.length) {
        return {
            candidateCount: 0,
            experienceSummary: '0 Years',
            majorityLocation: 'Flexible',
            availabilitySummary: 'TBD'
        };
    }

    const exps = candidates.map((c) => Number(c.totalExperience || 0));
    const minExp = Math.min(...exps);
    const maxExp = Math.max(...exps);
    const experienceSummary = minExp === maxExp ? `${minExp} Years` : `${minExp} – ${maxExp} Years`;

    const locFreq = new Map();
    candidates.forEach((c) => {
        const loc = String(c.currentLocation || '').trim();
        if (loc) locFreq.set(loc, (locFreq.get(loc) || 0) + 1);
    });
    let majorityLocation = 'Flexible';
    let bestCount = 0;
    for (const [loc, count] of locFreq.entries()) {
        if (count > bestCount) {
            majorityLocation = loc;
            bestCount = count;
        }
    }

    const notices = [...new Set(candidates.map((c) => c.availabilityLabel || c.noticePeriod).filter(Boolean))];
    const availabilitySummary = notices.slice(0, 2).join(' – ') || 'Immediate – 30 Days';

    return {
        candidateCount: candidates.length,
        experienceSummary,
        majorityLocation,
        availabilitySummary
    };
};

const listBuckets = async (req, res) => {
    try {
        const actor = req.atsActor;
        const posFilter = { companyId: req.companyId };
        if (!['super_admin', 'recruitment_manager'].includes(actor.atsRole)) {
            posFilter.positionOwnerId = actor.userId;
        }

        const positions = await AtsPosition.find(posFilter)
            .select('title positionCode clientName location status bucketId bucketCode positionOwnerId')
            .populate('positionOwnerId', 'firstName lastName email')
            .sort({ createdAt: -1 })
            .lean();

        const positionIds = positions.map((p) => p._id);
        const [buckets, approvedCandidates] = await Promise.all([
            AtsBucket.find({ companyId: req.companyId, positionId: { $in: positionIds } }).lean(),
            AtsCandidate.find({
                companyId: req.companyId,
                positionId: { $in: positionIds },
                isInApprovedBucket: true
            })
                .select('-resumeRawText')
                .sort({ bucketAddedAt: -1 })
                .lean()
        ]);

        const bucketByPos = new Map(buckets.map((b) => [String(b.positionId), b]));
        const candsByPos = new Map();
        approvedCandidates.forEach((c) => {
            const key = String(c.positionId);
            if (!candsByPos.has(key)) candsByPos.set(key, []);
            candsByPos.get(key).push(c);
        });

        const result = positions
            .filter((pos) => (candsByPos.get(String(pos._id)) || []).length > 0)
            .map((pos) => {
            const b = bucketByPos.get(String(pos._id));
            const cands = candsByPos.get(String(pos._id)) || [];
            return {
                bucketId: b?._id || pos.bucketId,
                bucketCode: b?.bucketCode || pos.bucketCode,
                title: b?.title || `${pos.title} – Shortlisted`,
                position: pos,
                lastClientSharedAt: b?.lastClientSharedAt || null,
                totalClientSubmissions: b?.totalClientSubmissions || 0,
                summary: summarizeBucketCandidates(cands),
                candidates: cands
            };
        });

        return res.json({ buckets: result });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to fetch approved buckets' });
    }
};

const getPositionBucket = async (req, res) => {
    try {
        const position = req.atsPosition;
        const bucket = await ensurePositionBucket(req.companyId, position, req.atsActor.userId);

        const [approvedCandidates, statusAgg] = await Promise.all([
            AtsCandidate.find({
                companyId: req.companyId,
                positionId: position._id,
                isInApprovedBucket: true
            })
                .select('-resumeRawText')
                .sort({ bucketAddedAt: -1, submittedAt: -1 })
                .lean(),
            AtsCandidate.aggregate([
                { $match: { companyId: req.companyId, positionId: position._id, isDeleted: { $ne: true } } },
                {
                    $group: {
                        _id: null,
                        total: { $sum: 1 },
                        approved: { $sum: { $cond: [{ $eq: ['$isInApprovedBucket', true] }, 1, 0] } },
                        pending: { $sum: { $cond: [{ $in: ['$reviewDecision', ['Pending', 'On Hold', 'Info Requested']] }, 1, 0] } },
                        rejected: { $sum: { $cond: [{ $eq: ['$reviewDecision', 'Rejected'] }, 1, 0] } }
                    }
                }
            ])
        ]);

        return res.json({
            bucket: {
                _id: bucket._id,
                bucketCode: bucket.bucketCode,
                title: bucket.title,
                lastClientSharedAt: bucket.lastClientSharedAt,
                totalClientSubmissions: bucket.totalClientSubmissions
            },
            position,
            counts: statusAgg[0] || { total: 0, approved: 0, pending: 0, rejected: 0 },
            summary: summarizeBucketCandidates(approvedCandidates),
            candidates: approvedCandidates
        });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to fetch position bucket' });
    }
};

const bulkBucketAction = async (req, res) => {
    try {
        const position = req.atsPosition;
        const { candidateIds = [], action, reason = '' } = req.body || {};
        if (!Array.isArray(candidateIds) || !candidateIds.length) {
            return res.status(400).json({ message: 'Select at least one candidate' });
        }

        const bucket = await ensurePositionBucket(req.companyId, position, req.atsActor.userId);
        const candidates = await AtsCandidate.find({
            _id: { $in: candidateIds },
            companyId: req.companyId,
            positionId: position._id
        });

        const now = new Date();
        for (const cand of candidates) {
            const prevStatus = cand.atsStatus;
            if (action === 'move_to_screening') {
                cand.isInApprovedBucket = false;
                cand.reviewDecision = 'Pending';
                cand.atsStatus = 'Under Review';
                cand.statusHistory.push({
                    status: 'Under Review',
                    previousStatus: prevStatus,
                    changedByName: req.atsActor.name,
                    changedByRole: req.atsActor.atsRole,
                    changedByUserId: req.atsActor.userId || null,
                    comment: reason || 'Moved back to screening from Approved Bucket',
                    changedAt: now
                });
                if (reason) {
                    cand.reviewComments.push({
                        text: `Moved back to screening: ${reason}`,
                        commentType: 'internal_note',
                        authorName: req.atsActor.name,
                        authorRole: req.atsActor.atsRole,
                        authorUserId: req.atsActor.userId || null,
                        createdAt: now
                    });
                }
                await cand.save();
            } else if (action === 'reject') {
                cand.isInApprovedBucket = false;
                cand.reviewDecision = 'Rejected';
                cand.atsStatus = 'Rejected';
                cand.statusHistory.push({
                    status: 'Rejected',
                    previousStatus: prevStatus,
                    changedByName: req.atsActor.name,
                    changedByRole: req.atsActor.atsRole,
                    changedByUserId: req.atsActor.userId || null,
                    comment: reason || 'Rejected from Approved Bucket',
                    changedAt: now
                });
                await cand.save();
            } else if (action === 'move_to_bucket') {
                cand.isInApprovedBucket = true;
                cand.bucketId = bucket._id;
                cand.bucketAddedAt = now;
                cand.reviewDecision = 'Approved';
                if (cand.atsStatus !== 'Submitted to Client') {
                    cand.atsStatus = 'Approved';
                }
                cand.statusHistory.push({
                    status: cand.atsStatus,
                    previousStatus: prevStatus,
                    changedByName: req.atsActor.name,
                    changedByRole: req.atsActor.atsRole,
                    changedByUserId: req.atsActor.userId || null,
                    comment: reason || 'Moved to Approved Bucket',
                    changedAt: now
                });
                await cand.save();
            }
        }

        if (action === 'move_to_bucket') {
            await AtsBucket.updateOne(
                { _id: bucket._id },
                { $addToSet: { candidateIds: { $each: candidates.map((c) => c._id) } } }
            );
        } else if (action === 'move_to_screening' || action === 'reject') {
            await AtsBucket.updateOne(
                { _id: bucket._id },
                { $pull: { candidateIds: { $in: candidateIds } } }
            );
        }

        await recordAtsActivity({
            companyId: req.companyId,
            positionId: position._id,
            action: `BUCKET_BULK_${String(action || '').toUpperCase()}`,
            description: `${req.atsActor.name} ran ${action} on ${candidates.length} candidate(s) in ${bucket.bucketCode}`,
            actor: req.atsActor,
            metadata: { candidateIds, reason }
        });

        return res.json({ updatedCount: candidates.length, action });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Bulk bucket action failed' });
    }
};

module.exports = {
    listBuckets,
    getPositionBucket,
    bulkBucketAction
};
