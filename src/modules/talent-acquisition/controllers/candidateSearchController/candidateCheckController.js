const Candidate = require('../../model/candidate.model');
const { HiringRequest } = require('../../model/hiringRequest.model');
const User = require('../../../user/user.model');
const mongoose = require('mongoose');
const {
    TA_CAPABILITIES,
    CROSS_TENANT_DUPLICATE_MESSAGE,
    buildAccessibleCandidateQuery,
    canAccessHiringRequestForCapability,
    findDuplicateCandidateForRequisition,
    isCandidateOwnedByUser,
    canOverrideDuplicateCandidateOwnership,
    buildDuplicateCandidateMessage,
    getUserDisplayName,
    applyDateRangeFilterToCandidateQuery
} = require('../../utils/candidateAccess');

exports.checkDuplicateCandidate = async (req, res) => {
    try {
        const { hiringRequestId, email, mobile, allowOwnedDuplicateUpdate } = req.query;

        if (!mongoose.Types.ObjectId.isValid(hiringRequestId)) {
            return res.status(400).json({ message: 'Invalid Hiring Request ID format' });
        }

        const hiringRequest = await HiringRequest.findOne({
            _id: hiringRequestId,
            $or: [
                { companyId: req.companyId },
                { 'sharedTenants.companyId': req.companyId }
            ]
        });
        if (!hiringRequest) {
            return res.status(404).json({ message: 'Hiring request not found' });
        }

        const isOwner = String(hiringRequest.companyId) === String(req.companyId);
        if (!isOwner) {
            const shareEntry = (hiringRequest.sharedTenants || []).find(
                st => String(st.companyId) === String(req.companyId)
            );
            if (!shareEntry || ['Pending', 'Rejected'].includes(shareEntry.status)) {
                return res.status(403).json({ message: 'Shared requisition access is not active.' });
            }
            if (shareEntry.accessLevel === 'view_only') {
                return res.status(403).json({ message: 'This shared requisition is configured as View Only.' });
            }
        }

        const canManageHiringRequest = await canAccessHiringRequestForCapability(
            hiringRequest,
            req.user,
            TA_CAPABILITIES.EDIT,
            req.companyId
        );

        if (!canManageHiringRequest) {
            return res.status(403).json({ message: 'Forbidden: You do not have permission to add candidates to this requisition' });
        }

        const { candidate: duplicateCandidate, isSameTenant } = await findDuplicateCandidateForRequisition({
            hiringRequest,
            submitterCompanyId: req.companyId,
            email,
            mobile
        });

        if (duplicateCandidate && !isSameTenant) {
            return res.status(200).json({
                exists: true,
                canAutoUpdate: false,
                ownedByCurrentUser: false,
                isCrossTenantDuplicate: true,
                uploadedByName: '',
                message: CROSS_TENANT_DUPLICATE_MESSAGE
            });
        }

        const ownedByCurrentUser = duplicateCandidate
            ? isCandidateOwnedByUser(duplicateCandidate, req.user?._id)
            : false;
        const hasDuplicateOverrideAccess = duplicateCandidate
            ? canOverrideDuplicateCandidateOwnership(req.user)
            : false;
        const canAutoUpdate = Boolean(allowOwnedDuplicateUpdate) && (ownedByCurrentUser || hasDuplicateOverrideAccess);

        return res.status(200).json({
            exists: Boolean(duplicateCandidate),
            canAutoUpdate,
            ownedByCurrentUser,
            isCrossTenantDuplicate: false,
            uploadedByName: getUserDisplayName(duplicateCandidate?.uploadedBy),
            message: duplicateCandidate
                ? buildDuplicateCandidateMessage(duplicateCandidate, req.user?._id, canAutoUpdate)
                : ''
        });
    } catch (error) {
        console.error('Error checking duplicate candidate:', error);
        return res.status(500).json({ message: 'Server error', error: error.message });
    }
};

exports.getCandidatesByPulledBy = async (req, res) => {
    try {
        const { userName } = req.params;
        const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
        const limit = Math.max(parseInt(req.query.limit, 10) || 10, 1);
        const skip = (page - 1) * limit;

        const cleanName = (userName || '').trim();
        const escaped = cleanName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

        let userMatchIds = [];
        if (cleanName) {
            const matchedUsers = await User.find({
                companyId: req.companyId,
                $or: [
                    { firstName: { $regex: new RegExp(`^${escaped}$`, 'i') } },
                    { lastName: { $regex: new RegExp(`^${escaped}$`, 'i') } },
                    { $expr: { $regexMatch: { input: { $concat: ['$firstName', ' ', '$lastName'] }, regex: new RegExp(`^${escaped}$`, 'i') } } }
                ]
            }).select('_id');
            userMatchIds = matchedUsers.map(u => u._id);
        }

        const userCriteria = userMatchIds.length > 0
            ? {
                $or: [
                    { profilePulledBy: { $regex: new RegExp(`^${escaped}$`, 'i') } },
                    { uploadedBy: { $in: userMatchIds } }
                ]
            }
            : { profilePulledBy: { $regex: new RegExp(`^${escaped}$`, 'i') } };

        const query = await buildAccessibleCandidateQuery(req.companyId, req.user, userCriteria, { capability: TA_CAPABILITIES.VIEW });

        const effectiveStartDate = req.query.startDate || req.query.dateFrom;
        const effectiveEndDate = req.query.endDate || req.query.dateTo;
        if (effectiveStartDate || effectiveEndDate) {
            const startD = effectiveStartDate ? new Date(effectiveStartDate) : null;
            let endD = effectiveEndDate ? new Date(effectiveEndDate) : null;
            if (endD && !isNaN(endD.getTime())) {
                endD = new Date(effectiveEndDate.includes('T') ? effectiveEndDate : `${effectiveEndDate}T23:59:59.999Z`);
            }
            const dateConditions = [];
            if (startD && !isNaN(startD.getTime())) {
                dateConditions.push({
                    $or: [
                        { createdAt: { $gte: startD } },
                        { uploadedAt: { $gte: startD } }
                    ]
                });
            }
            if (endD && !isNaN(endD.getTime())) {
                dateConditions.push({
                    $or: [
                        { createdAt: { $lte: endD } },
                        { uploadedAt: { $lte: endD } }
                    ]
                });
            }
            if (dateConditions.length > 0) {
                if (!query.$and) query.$and = [];
                query.$and.push(...dateConditions);
            }
        }

        const [totalCandidates, summaryRows, candidates] = await Promise.all([
            Candidate.countDocuments(query),
            Candidate.aggregate([
                { $match: query },
                {
                    $project: {
                        status: 1,
                        decision: 1,
                        hiringRequestId: 1,
                        interviewRounds: { $ifNull: ['$interviewRounds', []] }
                    }
                },
                {
                    $addFields: {
                        interviewRoundsCount: { $size: '$interviewRounds' },
                        failedRoundsCount: {
                            $size: {
                                $filter: {
                                    input: '$interviewRounds',
                                    as: 'round',
                                    cond: { $eq: ['$$round.status', 'Failed'] }
                                }
                            }
                        }
                    }
                },
                {
                    $group: {
                        _id: null,
                        total: { $sum: 1 },
                        requisitionsWorkedOn: { $addToSet: '$hiringRequestId' },
                        interested: {
                            $sum: {
                                $cond: [
                                    {
                                        $and: [
                                            { $eq: ['$status', 'Interested'] },
                                            { $not: [{ $in: ['$decision', ['Rejected', 'On Hold', 'Did Not Turn Up']] }] },
                                            { $eq: ['$interviewRoundsCount', 0] }
                                        ]
                                    },
                                    1,
                                    0
                                ]
                            }
                        },
                        inInterviews: {
                            $sum: {
                                $cond: [
                                    {
                                        $and: [
                                            { $gt: ['$interviewRoundsCount', 0] },
                                            { $not: [{ $in: ['$decision', ['Rejected', 'On Hold', 'Did Not Turn Up']] }] },
                                            { $eq: ['$failedRoundsCount', 0] }
                                        ]
                                    },
                                    1,
                                    0
                                ]
                            }
                        },
                        rejected: {
                            $sum: {
                                $cond: [{ $in: ['$decision', ['Rejected', 'Did Not Turn Up']] }, 1, 0]
                            }
                        },
                        onHold: {
                            $sum: {
                                $cond: [{ $eq: ['$decision', 'On Hold'] }, 1, 0]
                            }
                        }
                    }
                }
            ]),
            Candidate.find(query)
                .populate('hiringRequestId', 'requestId roleDetails')
                .populate('uploadedBy', 'firstName lastName email')
                .sort({ uploadedAt: -1 })
                .skip(skip)
                .limit(limit)
                .lean()
        ]);

        const rawSummary = summaryRows[0] || {};
        const summary = {
            total: totalCandidates,
            requisitionsWorkedOn: Array.isArray(rawSummary.requisitionsWorkedOn) ? rawSummary.requisitionsWorkedOn.length : 0,
            interested: rawSummary.interested || 0,
            inInterviews: rawSummary.inInterviews || 0,
            rejected: rawSummary.rejected || 0,
            onHold: rawSummary.onHold || 0
        };

        res.status(200).json({
            count: totalCandidates,
            currentPage: page,
            limit,
            totalPages: Math.ceil(totalCandidates / limit) || 1,
            summary,
            candidates
        });

    } catch (error) {
        console.error('Error fetching candidates by pulled by:', error);
        res.status(500).json({ message: 'Server error fetching candidates', error: error.message });
    }
};
