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

        const interviewOnly = String(req.query.interviewOnly || '').toLowerCase() === 'true';
        const candidateListQuery = interviewOnly
            ? {
                $and: [
                    query,
                    {
                        'interviewRounds.0': { $exists: true },
                        decision: { $nin: ['Rejected', 'On Hold', 'Did Not Turn Up'] },
                        'interviewRounds.status': { $ne: 'Failed' }
                    }
                ]
            }
            : query;

        const [totalSourced, totalFilteredCandidates, summaryRows, requisitionRows, candidates] = await Promise.all([
            Candidate.countDocuments(query),
            interviewOnly ? Candidate.countDocuments(candidateListQuery) : Promise.resolve(null),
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
            Candidate.aggregate([
                { $match: query },
                {
                    $project: {
                        hiringRequestId: 1,
                        status: 1,
                        decision: 1,
                        profileShared: 1,
                        isProfileShared: 1,
                        profileSharedAt: 1,
                        phase2Decision: 1,
                        phase2InterviewStatus: 1,
                        phase2InterviewerFeedback: 1,
                        activityDate: { $ifNull: ['$uploadedAt', '$createdAt'] },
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
                        },
                        hasExplicitPhase2Activity: {
                            $or: [
                                { $and: [{ $ne: [{ $ifNull: ['$phase2Decision', ''] }, ''] }, { $ne: ['$phase2Decision', 'None'] }] },
                                { $and: [{ $ne: [{ $ifNull: ['$phase2InterviewStatus', ''] }, ''] }, { $ne: ['$phase2InterviewStatus', 'None'] }] },
                                { $ne: [{ $ifNull: ['$phase2InterviewerFeedback', ''] }, ''] },
                                {
                                    $gt: [
                                        {
                                            $size: {
                                                $filter: {
                                                    input: '$interviewRounds',
                                                    as: 'round',
                                                    cond: {
                                                        $or: [
                                                            { $eq: ['$$round.phaseOrder', 2] },
                                                            { $eq: ['$$round.roundNumber', 2] },
                                                            { $eq: ['$$round.phase', 2] }
                                                        ]
                                                    }
                                                }
                                            }
                                        },
                                        0
                                    ]
                                }
                            ]
                        }
                    }
                },
                {
                    $addFields: {
                        isProfileSharedItem: {
                            $and: [
                                {
                                    $not: [
                                        {
                                            $and: [
                                                { $in: ['$decision', ['Rejected', 'Did Not Turn Up', 'Left in between']] },
                                                { $not: ['$hasExplicitPhase2Activity'] }
                                            ]
                                        }
                                    ]
                                },
                                {
                                    $or: [
                                        { $eq: ['$profileShared', true] },
                                        { $eq: ['$isProfileShared', true] },
                                        { $ne: [{ $ifNull: ['$profileSharedAt', null] }, null] },
                                        { $in: ['$decision', ['Shortlisted', 'Profile Shared']] },
                                        '$hasExplicitPhase2Activity'
                                    ]
                                }
                            ]
                        }
                    }
                },
                {
                    $group: {
                        _id: '$hiringRequestId',
                        candidatesCount: { $sum: 1 },
                        relevantCount: {
                            $sum: {
                                $cond: [{ $eq: ['$status', 'Interested'] }, 1, 0]
                            }
                        },
                        profileSharedCount: {
                            $sum: {
                                $cond: ['$isProfileSharedItem', 1, 0]
                            }
                        },
                        inInterviewsCount: {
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
                        lastActivityAt: { $max: '$activityDate' }
                    }
                },
                { $sort: { lastActivityAt: -1 } }
            ]),
            Candidate.find(candidateListQuery)
                .populate('hiringRequestId', 'requestId roleDetails')
                .populate('uploadedBy', 'firstName lastName email')
                .sort({ uploadedAt: -1 })
                .skip(skip)
                .limit(limit)
                .lean()
        ]);

        const totalCandidates = interviewOnly ? (totalFilteredCandidates || 0) : totalSourced;
        const requisitionIds = requisitionRows.map((row) => row._id).filter(Boolean);
        const hiringRequests = requisitionIds.length > 0
            ? await HiringRequest.find({ _id: { $in: requisitionIds } })
                .select('requestId roleDetails client status createdAt')
                .lean()
            : [];
        const hiringRequestMap = new Map(hiringRequests.map((hr) => [String(hr._id), hr]));
        const requisitions = requisitionRows
            .map((row) => {
                const hr = hiringRequestMap.get(String(row._id));
                if (!hr) return null;
                return {
                    _id: hr._id,
                    requestId: hr.requestId || '-',
                    title: hr.roleDetails?.title || 'Unknown Role',
                    department: hr.roleDetails?.department || '-',
                    client: hr.client || '-',
                    status: hr.status || '-',
                    candidatesCount: row.candidatesCount || 0,
                    relevantCount: row.relevantCount || 0,
                    profileSharedCount: row.profileSharedCount || 0,
                    inInterviewsCount: row.inInterviewsCount || 0,
                    lastActivityAt: row.lastActivityAt || hr.createdAt
                };
            })
            .filter(Boolean);

        const rawSummary = summaryRows[0] || {};
        const summary = {
            total: totalSourced,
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
            requisitions,
            candidates
        });

    } catch (error) {
        console.error('Error fetching candidates by pulled by:', error);
        res.status(500).json({ message: 'Server error fetching candidates', error: error.message });
    }
};
