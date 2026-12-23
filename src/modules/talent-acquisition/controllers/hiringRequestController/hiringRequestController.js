const path = require('path');
const fs = require('fs');
const mongoose = require('mongoose');
const { HiringRequest } = require('../../model/hiringRequest.model');
const Client = require('../../../client/client.model');
const ApprovalWorkflow = require('../../../workflow/approvalWorkflow.model');
const User = require('../../../user/user.model');
const Candidate = require('../../model/candidate.model');
const Company = require('../../../company/company.model');
const SequenceCounter = require('../../../workflow/sequenceCounter.model');
const NotificationService = require('../../../../services/notificationService');
const { copyTemplatePhasesForHiringRequest } = require('../../utils/phaseTemplateUtils');
const {
    buildAccessibleHiringRequestQuery,
    canAccessHiringRequest,
    evaluateHiringRequestRejectionAction
} = require('../../utils/hiringRequestAccess');
const {
    getClientAssignedUserIds,
    mergeAssignedUsersWithClientAssignments
} = require('../../../client/clientAssignmentSync');

const HIRING_REQUEST_SEQUENCE_KEY = 'hiring_request';

const parseBooleanQueryValue = (val) => {
    if (val === true || val === 'true' || val === 1 || val === '1') return true;
    if (val === false || val === 'false' || val === 0 || val === '0') return false;
    return undefined;
};

const formatHiringRequestId = (counter) => {
    return `REQ-${String(counter).padStart(4, '0')}`;
};

const getNextHiringRequestId = async (companyId, session = null) => {
    const counter = await SequenceCounter.getNextSequence(
        companyId,
        HIRING_REQUEST_SEQUENCE_KEY,
        1,
        session
    );
    return formatHiringRequestId(counter);
};

const populateFullHiringRequestDoc = (query) => {
    return query
        .populate('companyId', 'name subdomain email settings.logo')
        .populate('requestor', 'firstName lastName email employeeCode profilePicture')
        .populate('createdBy', 'firstName lastName email employeeCode profilePicture')
        .populate('ownership.hiringManager', 'firstName lastName email employeeCode profilePicture')
        .populate('recruitmentTeam.hiringManager', 'firstName lastName email employeeCode profilePicture')
        .populate('recruitmentTeam.assignedRecruiters', 'firstName lastName email employeeCode profilePicture')
        .populate('approvalChain.specificApprover', 'firstName lastName email employeeCode profilePicture')
        .populate('approvalChain.actionBy', 'firstName lastName email employeeCode profilePicture')
        .populate('approvalChain.approvedBy', 'firstName lastName email employeeCode profilePicture')
        .populate('approvalChain.approvers', 'firstName lastName email employeeCode profilePicture')
        .populate('assignedUsers', 'firstName lastName email employeeCode profilePicture')
        .populate('analyticsViewers', 'firstName lastName email employeeCode profilePicture')
        .populate('previousRequestId', 'requestId roleDetails status isPublic isJobVisible isResourceGatewayPublic wasEverPublished createdAt closedAt updatedAt')
        .populate('reopenedToId', 'requestId roleDetails status isPublic isJobVisible isResourceGatewayPublic wasEverPublished createdAt closedAt updatedAt')
        .populate('sharedTenants.companyId', 'name subdomain email settings.logo')
        .populate('sharedTenants.sharedBy', 'firstName lastName email')
        .populate('sharedTenants.assignedUsers', 'firstName lastName email employeeCode profilePicture')
        .populate('sharedTenants.analyticsViewers', 'firstName lastName email employeeCode profilePicture')
        .populate('sharedTenants.interviewPanel', 'firstName lastName email employeeCode profilePicture');
};

exports.createHiringRequest = async (req, res) => {
    try {
        const {
            roleDetails,
            employmentDetails,
            hiringDetails,
            requirements,
            recruitmentTeam,
            approvalChain,
            jdFileUrl,
            jdPublicId,
            jdText,
            remarks,
            client
        } = req.body;

        const requestingUserId = req.user._id;
        const isDraft = req.query.submit === 'false' || req.body.submit === false;

        let jobTitle = (roleDetails?.title || roleDetails?.jobTitle || req.body.jobTitle || '').trim();
        let numberOfPositions = hiringDetails?.openPositions ?? hiringDetails?.numberOfOpenings ?? employmentDetails?.numberOfPositions ?? req.body.openPositions ?? req.body.numberOfPositions;
        let workLocation = (requirements?.location || requirements?.workLocation || employmentDetails?.workLocation || req.body.location || '').trim();

        if (isDraft) {
            if (!jobTitle) jobTitle = 'Untitled Position';
            if (numberOfPositions === undefined || numberOfPositions === null || isNaN(Number(numberOfPositions))) numberOfPositions = 1;
        }

        if (!jobTitle || numberOfPositions === undefined || numberOfPositions === null || isNaN(Number(numberOfPositions))) {
            return res.status(400).json({ message: 'Job title and number of positions are required' });
        }

        const normalizedClientName = client ? client.trim() : 'General';

        const assignedRecruiters = await mergeAssignedUsersWithClientAssignments({
            companyId: req.companyId,
            clientName: normalizedClientName,
            assignedUsers: recruitmentTeam?.assignedRecruiters || []
        });

        const rawWorkflowId = req.body.workflowId;
        const rawInterviewWorkflowId = req.body.interviewWorkflowId;

        const validWorkflowId = (rawWorkflowId && mongoose.Types.ObjectId.isValid(rawWorkflowId))
            ? new mongoose.Types.ObjectId(rawWorkflowId)
            : null;

        const validInterviewWorkflowId = (rawInterviewWorkflowId && mongoose.Types.ObjectId.isValid(rawInterviewWorkflowId))
            ? new mongoose.Types.ObjectId(rawInterviewWorkflowId)
            : null;

        let workflow = null;
        if (validWorkflowId) {
            workflow = await ApprovalWorkflow.findOne({
                _id: validWorkflowId,
                companyId: req.companyId,
                isActive: true
            });
        }
        if (!workflow) {
            workflow = await ApprovalWorkflow.findOne({
                companyId: req.companyId,
                module: { $in: ['TA', 'talent_acquisition'] },
                isActive: true
            });
        }

        let previousReq = null;
        if (req.body.previousRequestId && mongoose.Types.ObjectId.isValid(req.body.previousRequestId)) {
            previousReq = await HiringRequest.findOne({
                _id: req.body.previousRequestId,
                companyId: req.companyId
            });
        }

        let resolvedClientId = req.body.clientId;
        if (!resolvedClientId && normalizedClientName) {
            const matchedClient = await Client.findOne({
                companyId: req.companyId,
                $or: [
                    { name: { $regex: new RegExp(`^${normalizedClientName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') } },
                    { companyName: { $regex: new RegExp(`^${normalizedClientName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') } }
                ]
            }).select('_id').lean();
            if (matchedClient) resolvedClientId = matchedClient._id;
        }

        let hiringRequestData = {
            ...req.body,
            companyId: req.companyId,
            requestor: requestingUserId,
            createdBy: requestingUserId,
            client: normalizedClientName,
            clientId: resolvedClientId || undefined,
            workflowId: validWorkflowId || (workflow ? workflow._id : null),
            interviewWorkflowId: validInterviewWorkflowId,
            previousRequestId: previousReq ? previousReq._id : undefined,
            requisitionScope: req.body.requisitionScope === 'International' ? 'International' : 'National',
            requisitionCountry: req.body.requisitionScope === 'International' ? String(req.body.requisitionCountry || '').trim() : '',
            isPublic: req.body.isPublic !== undefined ? Boolean(req.body.isPublic) : (previousReq ? Boolean(previousReq.isPublic) : false),
            isJobVisible: req.body.isJobVisible !== undefined ? Boolean(req.body.isJobVisible) : (previousReq ? Boolean(previousReq.isJobVisible ?? previousReq.isPublic) : false),
            isResourceGatewayPublic: req.body.isResourceGatewayPublic !== undefined ? Boolean(req.body.isResourceGatewayPublic) : (previousReq ? Boolean(previousReq.isResourceGatewayPublic) : false),
            wasEverPublished: req.body.wasEverPublished !== undefined ? Boolean(req.body.wasEverPublished) : (previousReq ? Boolean(previousReq.wasEverPublished || previousReq.isPublic || previousReq.isResourceGatewayPublic) : false),
            roleDetails: {
                department: 'General',
                employmentType: 'Full-time',
                ...roleDetails,
                title: jobTitle
            },
            purpose: req.body.purpose || 'New Position',
            requirements: {
                ...requirements,
                location: workLocation
            },
            hiringDetails: {
                openPositions: Number(numberOfPositions),
                originalOpenPositions: Number(numberOfPositions),
                ...hiringDetails
            },
            ownership: {
                hiringManager: req.body.ownership?.hiringManager || requestingUserId,
                interviewPanel: req.body.ownership?.interviewPanel || []
            },
            recruitmentTeam: {
                ...recruitmentTeam,
                assignedRecruiters
            },
            jdFileUrl,
            jdPublicId,
            jdText,
            remarks,
            jobDescription: req.body.jobDescription !== undefined ? req.body.jobDescription : (jdText || ''),
            jobDescriptionFile: req.body.jobDescriptionFile !== undefined ? req.body.jobDescriptionFile : (jdFileUrl || ''),
            aiPrompt: req.body.aiPrompt !== undefined ? String(req.body.aiPrompt || '') : '',
            interviewQuestions: req.body.interviewQuestions !== undefined ? String(req.body.interviewQuestions || '') : '',
            publicJobDescription: req.body.publicJobDescription !== undefined ? req.body.publicJobDescription : (req.body.jobDescription || jdText || ''),
            publicJobTitle: req.body.publicJobTitle || jobTitle,
            resumeNotificationSettings: {
                enabled: Boolean(req.body.resumeNotificationSettings?.enabled),
                recipientEmail: req.body.resumeNotificationSettings?.enabled
                    ? String(req.body.resumeNotificationSettings?.recipientEmail || '').trim().toLowerCase()
                    : ''
            }
        };

        const isSubmit = parseBooleanQueryValue(req.query.submit) ?? true;

        if (!isSubmit) {
            hiringRequestData.status = 'Draft';
            hiringRequestData.currentApprovalLevel = 1;
        } else if (workflow && Array.isArray(workflow.levels) && workflow.levels.length > 0) {
            hiringRequestData.status = 'Pending Approval';
            hiringRequestData.currentApprovalLevel = 1;
            hiringRequestData.workflowId = workflow._id;

            hiringRequestData.approvalChain = workflow.levels.map((lvl, index) => {
                const approverList = (Array.isArray(lvl.approvers) && lvl.approvers.length > 0)
                    ? lvl.approvers
                    : (lvl.specificUser ? [lvl.specificUser] : []);
                return {
                    level: lvl.levelCheck || (index + 1),
                    role: lvl.role,
                    approvers: approverList,
                    specificApprover: approverList[0] || lvl.specificUser || null,
                    status: 'Pending'
                };
            });
        } else if (approvalChain && Array.isArray(approvalChain) && approvalChain.length > 0) {
            hiringRequestData.status = 'Pending Approval';
            hiringRequestData.currentApprovalLevel = 1;
            hiringRequestData.approvalChain = approvalChain.map((approver, index) => {
                const specApp = approver.userId || approver.specificApprover || null;
                const approverList = (Array.isArray(approver.approvers) && approver.approvers.length > 0)
                    ? approver.approvers
                    : (specApp ? [specApp] : []);
                return {
                    level: approver.level || (index + 1),
                    specificApprover: specApp,
                    approvers: approverList,
                    status: 'Pending'
                };
            });
        } else {
            const defaultApprover = req.body.ownership?.hiringManager || requestingUserId;
            hiringRequestData.status = 'Pending Approval';
            hiringRequestData.currentApprovalLevel = 1;
            hiringRequestData.approvalChain = [{
                level: 1,
                specificApprover: defaultApprover,
                approvers: [defaultApprover],
                status: 'Pending'
            }];
        }

        let savedRequest = null;
        let retryCount = 0;
        const maxRetries = 3;

        while (!savedRequest && retryCount < maxRetries) {
            try {
                const requestId = await getNextHiringRequestId(req.companyId);
                const hiringRequest = new HiringRequest({
                    ...hiringRequestData,
                    requestId
                });
                savedRequest = await hiringRequest.save();
            } catch (err) {
                if (err.code === 11000 && err.keyPattern?.requestId) {
                    retryCount++;
                    if (retryCount >= maxRetries) {
                        throw new Error('Failed to generate unique Hiring Request ID. Please try again.');
                    }
                } else {
                    throw err;
                }
            }
        }

        if (previousReq) {
            await HiringRequest.findByIdAndUpdate(previousReq._id, {
                reopenedToId: savedRequest._id
            });
        }

        try {
            await copyTemplatePhasesForHiringRequest(savedRequest, req.companyId, req.user._id);
        } catch (copyErr) {
            console.error('Failed to copy default phase templates:', copyErr);
        }

        if (savedRequest.status === 'Pending Approval') {
            const io = req.app.get('io');
            const firstLevel = savedRequest.approvalChain.find(item => item.level === 1);
            let approverUserIds = [];

            if (firstLevel?.specificApprover) {
                approverUserIds.push(firstLevel.specificApprover);
            } else if (firstLevel?.approverRole) {
                const usersWithRole = await User.find({
                    companyId: req.companyId,
                    roles: firstLevel.approverRole,
                    isActive: true
                }).select('_id');
                approverUserIds = usersWithRole.map(u => u._id);
            }

            for (const userId of approverUserIds) {
                await NotificationService.createNotification(io, {
                    user: userId,
                    companyId: req.companyId,
                    preferenceKey: 'ta_hiring_request_pending',
                    title: 'Hiring Request Approval Needed',
                    message: `A new Hiring Request (${savedRequest.requestId} - ${savedRequest.roleDetails.jobTitle}) requires your approval.`,
                    type: 'Approval',
                    link: `/talent-acquisition/hiring-requests/${savedRequest._id}`,
                    origin: req.headers.origin
                });
            }
        }

        res.status(201).json({
            message: savedRequest.status === 'Approved'
                ? 'Hiring request created and auto-approved successfully'
                : 'Hiring request created and submitted for approval',
            hiringRequest: savedRequest
        });

    } catch (error) {
        console.error('Error creating hiring request:', error);
        res.status(500).json({ message: 'Failed to create hiring request', error: error.message });
    }
};

exports.getHiringRequests = async (req, res) => {
    try {
        res.set('Cache-Control', 'private, max-age=30, stale-while-revalidate=30');
        const accessibleQuery = await buildAccessibleHiringRequestQuery(req.companyId, req.user);

        const { search, status, client, page, limit, type, requisitionScope } = req.query;

        let filterQuery = { ...accessibleQuery };

        if (type === 'shared') {
            filterQuery.sharedTenants = {
                $elemMatch: {
                    companyId: req.companyId,
                    status: { $nin: ['Pending', 'Rejected'] }
                }
            };
            delete filterQuery.companyId;
            delete filterQuery.$or;
        } else if (type === 'shared_by_me') {
            filterQuery.companyId = req.companyId;
            filterQuery['sharedTenants.0'] = { $exists: true };
            delete filterQuery.$or;
        } else if (type === 'internal') {
            filterQuery.companyId = req.companyId;
            delete filterQuery['sharedTenants.companyId'];
            delete filterQuery.sharedTenants;
            delete filterQuery.$or;
        }

        if (status && status !== 'All') {
            if (['Pending', 'Pending_Approval', 'Pending Approval'].includes(status)) {
                filterQuery.status = { $in: ['Pending', 'Pending Approval', 'Pending_Approval', 'Pending_L1', 'Pending_Final', 'Submitted'] };
            } else {
                filterQuery.status = status;
            }
        }

        if (requisitionScope === 'International') {
            filterQuery.requisitionScope = 'International';
        } else if (requisitionScope === 'National') {
            filterQuery.$and = (filterQuery.$and || []).concat([
                {
                    $or: [
                        { requisitionScope: 'National' },
                        { requisitionScope: { $exists: false } },
                        { requisitionScope: null },
                        { requisitionScope: '' }
                    ]
                }
            ]);
        }

        if (client && client.trim()) {
            const escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const clientRegex = new RegExp(`^${escapeRegex(client.trim())}$`, 'i');
            const clientOr = [
                { companyId: req.companyId, client: clientRegex },
                {
                    sharedTenants: {
                        $elemMatch: {
                            companyId: req.companyId,
                            status: { $nin: ['Pending', 'Rejected'] },
                            assignedClient: clientRegex
                        }
                    }
                },
                {
                    client: clientRegex,
                    sharedTenants: {
                        $elemMatch: {
                            companyId: req.companyId,
                            status: { $nin: ['Pending', 'Rejected'] },
                            $or: [
                                { assignedClient: { $exists: false } },
                                { assignedClient: '' },
                                { assignedClient: null }
                            ]
                        }
                    }
                }
            ];
            filterQuery.$and = (filterQuery.$and || []).concat([{ $or: clientOr }]);
        }

        if (search && search.trim()) {
            const searchRegex = new RegExp(search.trim(), 'i');
            const searchOr = [
                { requestId: searchRegex },
                { client: searchRegex },
                { 'roleDetails.title': searchRegex },
                { 'roleDetails.jobTitle': searchRegex },
                { 'roleDetails.department': searchRegex }
            ];

            if (filterQuery.$or) {
                filterQuery.$and = (filterQuery.$and || []).concat([
                    { $or: filterQuery.$or },
                    { $or: searchOr }
                ]);
                delete filterQuery.$or;
            } else {
                filterQuery.$or = searchOr;
            }
        }

        const pageNum = parseInt(page, 10) || 1;
        let totalRequests;
        let requests;

        if (limit === 'all') {
            totalRequests = await HiringRequest.countDocuments(filterQuery);
            const limitNum = Math.max(1, totalRequests);
            requests = await populateFullHiringRequestDoc(
                HiringRequest.find(filterQuery).select('-jdText')
            )
                .sort({ createdAt: -1 })
                .skip((pageNum - 1) * limitNum)
                .limit(limitNum)
                .lean();
        } else {
            const limitNum = parseInt(limit, 10) || 50;
            const skip = (pageNum - 1) * limitNum;
            [totalRequests, requests] = await Promise.all([
                HiringRequest.countDocuments(filterQuery),
                populateFullHiringRequestDoc(
                    HiringRequest.find(filterQuery).select('-jdText')
                )
                    .sort({ createdAt: -1 })
                    .skip(skip)
                    .limit(limitNum)
                    .lean()
            ]);
        }

        const limitNum = parseInt(limit, 10) || (limit === 'all' ? Math.max(1, totalRequests) : 50);
        const totalPages = Math.ceil(totalRequests / limitNum) || 1;

        const reqIds = requests.map(r => r._id);
        if (reqIds.length > 0) {
            const candidateCounts = await Candidate.aggregate([
                {
                    $match: {
                        isDeleted: { $ne: true },
                        hiringRequestId: { $in: reqIds }
                    }
                },
                {
                    $group: {
                        _id: '$hiringRequestId',
                        totalSourced: { $sum: 1 },
                        totalInterested: {
                            $sum: {
                                $cond: [
                                    {
                                        $or: [
                                            { $eq: ['$status', 'Interested'] },
                                            { $in: ['Interested', { $ifNull: ['$statusHistory.status', []] }] }
                                        ]
                                    },
                                    1,
                                    0
                                ]
                            }
                        },
                        totalInterviewScheduled: {
                            $sum: {
                                $cond: [
                                    {
                                        $or: [
                                            { $eq: ['$status', 'Interview Scheduled'] },
                                            { $eq: ['$status', 'In Interview'] },
                                            { $in: ['Scheduled', { $ifNull: ['$interviewRounds.status', []] }] },
                                            {
                                                $gt: [
                                                    {
                                                        $size: {
                                                            $filter: {
                                                                input: { $ifNull: ['$interviewRounds', []] },
                                                                as: 'ir',
                                                                cond: {
                                                                    $or: [
                                                                        { $eq: ['$$ir.status', 'Scheduled'] },
                                                                        { $ne: [{ $ifNull: ['$$ir.scheduledDate', null] }, null] }
                                                                    ]
                                                                }
                                                            }
                                                        }
                                                    },
                                                    0
                                                ]
                                            }
                                        ]
                                    },
                                    1,
                                    0
                                ]
                            }
                        }
                    }
                }
            ]);

            const countMap = {};
            candidateCounts.forEach(c => {
                countMap[String(c._id)] = {
                    totalSourced: c.totalSourced || 0,
                    totalInterested: c.totalInterested || 0,
                    totalInterviewScheduled: c.totalInterviewScheduled || 0
                };
            });

            requests.forEach(r => {
                const stats = countMap[String(r._id)] || {};
                r.totalSourcedCandidates = stats.totalSourced || 0;
                r.totalInterestedCandidates = stats.totalInterested || 0;
                r.totalInterviewScheduledCandidates = stats.totalInterviewScheduled || 0;

                const ownerCompanyId = r.companyId?._id ? String(r.companyId._id) : String(r.companyId || '');
                const isOwner = ownerCompanyId === String(req.companyId);
                r.isOwner = isOwner;

                if (!isOwner) {
                    const shareEntry = Array.isArray(r.sharedTenants) && r.sharedTenants.find(
                        st => String(st.companyId?._id || st.companyId) === String(req.companyId)
                    );
                    r.isShared = true;
                    r.sharedWithCurrentTenant = true;
                    r.shareType = shareEntry?.shareType || 'all';
                    r.accessLevel = shareEntry?.accessLevel || 'full_access';
                    r.isViewOnly = r.accessLevel === 'view_only';
                    r.shareStatus = shareEntry?.status || 'Accepted';
                    r.originClient = r.client;
                    if (shareEntry?.assignedClient) {
                        r.client = shareEntry.assignedClient;
                    }
                    r.assignedClient = shareEntry?.assignedClient || '';
                    r.assignedUsers = Array.isArray(shareEntry?.assignedUsers) ? shareEntry.assignedUsers : [];
                    r.analyticsViewers = Array.isArray(shareEntry?.analyticsViewers) ? shareEntry.analyticsViewers : [];
                    r.ownership = {
                        ...(r.ownership || {}),
                        interviewPanel: Array.isArray(shareEntry?.interviewPanel) ? shareEntry.interviewPanel : []
                    };
                    r.sharedAt = shareEntry?.sharedAt || r.updatedAt || r.createdAt;
                    r.originCompanyName = r.companyId?.name || '';
                    r.originCompanySubdomain = r.companyId?.subdomain || '';
                } else {
                    r.isShared = false;
                    r.sharedWithCount = Array.isArray(r.sharedTenants) ? r.sharedTenants.length : 0;
                    r.sharedWithTenants = Array.isArray(r.sharedTenants)
                        ? r.sharedTenants.map((st) => ({
                            companyId: st.companyId?._id || st.companyId,
                            name: st.tenantName || st.companyId?.name || st.tenantSubdomain || 'Partner Workspace',
                            subdomain: st.tenantSubdomain || st.companyId?.subdomain || '',
                            status: st.status || 'Accepted',
                            assignedClient: st.assignedClient || '',
                            shareType: st.shareType || 'all',
                            accessLevel: st.accessLevel || 'full_access',
                            sharedAt: st.sharedAt || null
                        }))
                        : [];
                }
                r.sharingSettings = {
                    segregateTenantData: Boolean(r.sharingSettings?.segregateTenantData),
                    allowDuplicateCandidates: Boolean(r.sharingSettings?.allowDuplicateCandidates)
                };
            });
        }

        res.json({
            requests,
            totalPages,
            totalRequests,
            page: pageNum,
            limit: limitNum
        });
    } catch (error) {
        console.error('Error fetching hiring requests:', error);
        res.status(500).json({ message: 'Failed to fetch hiring requests', error: error.message });
    }
};

exports.getHiringRequestOptions = async (req, res) => {
    try {
        res.set('Cache-Control', 'private, max-age=30, stale-while-revalidate=30');
        const accessibleQuery = await buildAccessibleHiringRequestQuery(req.companyId, req.user);
        const requests = await HiringRequest.find(accessibleQuery)
            .select('requestId positionName roleDetails.title roleDetails.department client clientConfidential status isPublic isResourceGatewayPublic companyId createdAt')
            .sort({ createdAt: -1 })
            .limit(500)
            .lean();
        res.json({ requests });
    } catch (error) {
        console.error('Error fetching hiring request options:', error);
        res.status(500).json({ message: 'Failed to fetch hiring request options' });
    }
};

exports.getHiringRequestPhases = async (req, res) => {
    try {
        const hiringRequest = await HiringRequest.findOne({
            _id: req.params.id,
            $or: [
                { companyId: req.companyId },
                {
                    sharedTenants: {
                        $elemMatch: {
                            companyId: req.companyId,
                            status: { $nin: ['Pending', 'Rejected'] }
                        }
                    }
                }
            ]
        }).select('companyId sharedTenants phases recruitmentPhases useDynamicPhases ownership assignedUsers analyticsViewers client').lean();

        if (!hiringRequest) {
            return res.status(404).json({ message: 'Hiring request not found' });
        }

        const hasAccess = await canAccessHiringRequest(hiringRequest, req.companyId, req.user, { action: 'view' });
        if (!hasAccess) {
            return res.status(403).json({ message: 'Forbidden: You do not have permission to view this hiring request' });
        }

        res.json(hiringRequest.recruitmentPhases || hiringRequest.phases || []);
    } catch (error) {
        console.error('Error fetching hiring request phases:', error);
        res.status(500).json({ message: 'Failed to fetch hiring request phases', error: error.message });
    }
};

exports.getHiringRequestById = async (req, res) => {
    try {
        const hiringRequest = await populateFullHiringRequestDoc(
            HiringRequest.findOne({
                _id: req.params.id,
                $or: [
                    { companyId: req.companyId },
                    { 'sharedTenants.companyId': req.companyId }
                ]
            })
        ).lean();

        if (!hiringRequest) {
            return res.status(404).json({ message: 'Hiring request not found' });
        }

        const hasAccess = await canAccessHiringRequest(hiringRequest, req.companyId, req.user);
        if (!hasAccess) {
            return res.status(403).json({ message: 'Forbidden: You do not have permission to view this hiring request' });
        }

        const hrObj = hiringRequest.toObject ? hiringRequest.toObject() : { ...hiringRequest };
        const company = req.company || await Company.findById(req.companyId).select('settings.careers').lean();
        hrObj.isResourceGatewayEnabledForCompany = Boolean(company?.settings?.careers?.enableResourceGatewayPublishing);
        hrObj.isCrossTenantSharingEnabled = Boolean(company?.settings?.careers?.enableCrossTenantSharing);
        hrObj.isClientPortalAccessEnabled = Boolean(company?.settings?.careers?.enableClientPortalAccess);
        const PublicApplication = require('../../model/publicApplication.model');
        hrObj.publicApplicationsCount = await PublicApplication.countDocuments({ hiringRequestId: hiringRequest._id });

        const ownerCompanyId = hrObj.companyId?._id ? String(hrObj.companyId._id) : String(hrObj.companyId || '');
        const isOwner = ownerCompanyId === String(req.companyId);
        hrObj.isOwner = isOwner;

        if (!isOwner) {
            const shareEntry = Array.isArray(hrObj.sharedTenants) && hrObj.sharedTenants.find(
                st => String(st.companyId?._id || st.companyId) === String(req.companyId)
            );
            hrObj.isShared = true;
            hrObj.sharedWithCurrentTenant = true;
            hrObj.shareType = shareEntry?.shareType || 'all';
            hrObj.accessLevel = shareEntry?.accessLevel || 'full_access';
            hrObj.isViewOnly = hrObj.accessLevel === 'view_only';
            hrObj.shareStatus = shareEntry?.status || 'Accepted';
            hrObj.originClient = hrObj.client;
            if (shareEntry?.assignedClient) {
                hrObj.client = shareEntry.assignedClient;
            }
            hrObj.assignedClient = shareEntry?.assignedClient || '';
            hrObj.assignedUsers = Array.isArray(shareEntry?.assignedUsers) ? shareEntry.assignedUsers : [];
            hrObj.analyticsViewers = Array.isArray(shareEntry?.analyticsViewers) ? shareEntry.analyticsViewers : [];
            hrObj.ownership = {
                ...(hrObj.ownership || {}),
                interviewPanel: Array.isArray(shareEntry?.interviewPanel) ? shareEntry.interviewPanel : []
            };
            hrObj.sharedAt = shareEntry?.sharedAt || hrObj.updatedAt || hrObj.createdAt;
            hrObj.originCompanyName = hrObj.companyId?.name || '';
            hrObj.originCompanySubdomain = hrObj.companyId?.subdomain || '';
        } else {
            hrObj.isShared = false;
            hrObj.sharedWithCount = Array.isArray(hrObj.sharedTenants) ? hrObj.sharedTenants.length : 0;
        }
        hrObj.sharingSettings = {
            segregateTenantData: Boolean(hrObj.sharingSettings?.segregateTenantData),
            allowDuplicateCandidates: Boolean(hrObj.sharingSettings?.allowDuplicateCandidates)
        };

        if (Array.isArray(hrObj.approvalChain)) {
            hrObj.approvalChain = hrObj.approvalChain.map(step => ({
                ...step,
                approvedBy: step.approvedBy || step.actionBy,
                actionBy: step.actionBy || step.approvedBy,
                date: step.date || step.actionDate,
                actionDate: step.actionDate || step.date,
                comments: step.comments || step.remarks,
                remarks: step.remarks || step.comments
            }));
        }

        res.json(hrObj);
    } catch (error) {
        console.error('Error fetching hiring request:', error);
        res.status(500).json({ message: 'Failed to fetch hiring request', error: error.message });
    }
};

exports.updateHiringRequest = async (req, res) => {
    try {
        const hiringRequest = await HiringRequest.findOne({
            _id: req.params.id,
            companyId: req.companyId
        });

        if (!hiringRequest) {
            return res.status(404).json({ message: 'Hiring request not found' });
        }

        const hasAccess = await canAccessHiringRequest(hiringRequest, req.companyId, req.user);
        if (!hasAccess) {
            return res.status(403).json({ message: 'Forbidden: You do not have permission to update this hiring request' });
        }

        const {
            roleDetails,
            employmentDetails,
            recruitmentTeam,
            jdFileUrl,
            jdPublicId,
            jdText,
            remarks,
            recruitmentPhases,
            status,
            client
        } = req.body;

        if (roleDetails) hiringRequest.roleDetails = { ...(hiringRequest.roleDetails?.toObject?.() || hiringRequest.roleDetails || {}), ...roleDetails };
        if (req.body.requisitionScope === 'National' || req.body.requisitionScope === 'International') {
            hiringRequest.requisitionScope = req.body.requisitionScope;
            if (req.body.requisitionScope === 'National') {
                hiringRequest.requisitionCountry = '';
            }
        }
        if (req.body.requisitionCountry !== undefined && hiringRequest.requisitionScope === 'International') {
            hiringRequest.requisitionCountry = String(req.body.requisitionCountry || '').trim();
        }
        if (employmentDetails) hiringRequest.employmentDetails = { ...(hiringRequest.employmentDetails?.toObject?.() || hiringRequest.employmentDetails || {}), ...employmentDetails };
        if (req.body.hiringDetails) hiringRequest.hiringDetails = { ...(hiringRequest.hiringDetails?.toObject?.() || hiringRequest.hiringDetails || {}), ...req.body.hiringDetails };
        if (req.body.requirements) hiringRequest.requirements = { ...(hiringRequest.requirements?.toObject?.() || hiringRequest.requirements || {}), ...req.body.requirements };

        if (req.body.workflowId !== undefined) {
            hiringRequest.workflowId = (req.body.workflowId && mongoose.Types.ObjectId.isValid(req.body.workflowId))
                ? req.body.workflowId
                : null;
        }
        if (req.body.interviewWorkflowId !== undefined) {
            hiringRequest.interviewWorkflowId = (req.body.interviewWorkflowId && mongoose.Types.ObjectId.isValid(req.body.interviewWorkflowId))
                ? req.body.interviewWorkflowId
                : null;
        }

        if (client !== undefined) {
            hiringRequest.client = client ? client.trim() : null;
        }

        if (req.body.clientId !== undefined) {
            hiringRequest.clientId = req.body.clientId || null;
        } else if (client !== undefined && client) {
            const trimmed = client.trim();
            const matched = await Client.findOne({
                companyId: req.companyId,
                $or: [
                    { name: { $regex: new RegExp(`^${trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') } },
                    { companyName: { $regex: new RegExp(`^${trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') } }
                ]
            }).select('_id').lean();
            if (matched) hiringRequest.clientId = matched._id;
        }

        if (req.body.clientVisibility) {
            if (req.body.clientVisibility.enabled) {
                const company = req.company || await Company.findById(req.companyId).select('settings.careers').lean();
                if (!company?.settings?.careers?.enableClientPortalAccess) {
                    return res.status(403).json({
                        message: 'Client portal access is disabled for your workspace. Please contact Super Admin to enable this feature.'
                    });
                }
            }
            hiringRequest.clientVisibility = {
                ...(hiringRequest.clientVisibility?.toObject?.() || hiringRequest.clientVisibility || {}),
                ...req.body.clientVisibility
            };
        }

        if (recruitmentTeam) {
            const assignedRecruiters = await mergeAssignedUsersWithClientAssignments({
                companyId: req.companyId,
                clientName: hiringRequest.client,
                assignedUsers: recruitmentTeam.assignedRecruiters || []
            });

            hiringRequest.recruitmentTeam = {
                ...recruitmentTeam,
                assignedRecruiters
            };
        } else if (client !== undefined && hiringRequest.client) {
            const assignedRecruiters = await mergeAssignedUsersWithClientAssignments({
                companyId: req.companyId,
                clientName: hiringRequest.client,
                assignedUsers: hiringRequest.recruitmentTeam?.assignedRecruiters || []
            });

            hiringRequest.recruitmentTeam = {
                ...(hiringRequest.recruitmentTeam || {}),
                assignedRecruiters
            };
        }

        if (req.body.jobDescription !== undefined) {
            hiringRequest.jobDescription = req.body.jobDescription;
        } else if (jdText !== undefined) {
            hiringRequest.jobDescription = jdText;
        }

        if (req.body.jobDescriptionFile !== undefined) {
            hiringRequest.jobDescriptionFile = req.body.jobDescriptionFile;
        } else if (jdFileUrl !== undefined) {
            hiringRequest.jobDescriptionFile = jdFileUrl;
        }

        if (req.body.aiPrompt !== undefined) {
            hiringRequest.aiPrompt = String(req.body.aiPrompt || '');
        }

        if (req.body.interviewQuestions !== undefined) {
            hiringRequest.interviewQuestions = String(req.body.interviewQuestions || '');
        }

        if (req.body.publicJobDescription !== undefined) {
            hiringRequest.publicJobDescription = req.body.publicJobDescription;
        } else if (req.body.jobDescription !== undefined) {
            hiringRequest.publicJobDescription = req.body.jobDescription;
        }

        if (req.body.publicJobTitle !== undefined) {
            hiringRequest.publicJobTitle = req.body.publicJobTitle;
        } else if (roleDetails?.title) {
            hiringRequest.publicJobTitle = roleDetails.title;
        }

        if (req.body.resumeNotificationSettings !== undefined) {
            const enabled = Boolean(req.body.resumeNotificationSettings?.enabled);
            hiringRequest.resumeNotificationSettings = {
                enabled,
                recipientEmail: enabled
                    ? String(req.body.resumeNotificationSettings?.recipientEmail || '').trim().toLowerCase()
                    : ''
            };
        }

        if (req.body.clientConfidential !== undefined) {
            hiringRequest.clientConfidential = Boolean(req.body.clientConfidential);
        }

        if (req.body.purpose !== undefined) {
            hiringRequest.purpose = req.body.purpose;
        }

        if (req.body.replacementDetails !== undefined) {
            hiringRequest.replacementDetails = req.body.replacementDetails;
        }

        if (req.body.isPublic !== undefined) {
            hiringRequest.isPublic = Boolean(req.body.isPublic);
        }

        if (req.body.isJobVisible !== undefined) {
            hiringRequest.isJobVisible = Boolean(req.body.isJobVisible);
        }

        if (req.body.isResourceGatewayPublic !== undefined) {
            hiringRequest.isResourceGatewayPublic = Boolean(req.body.isResourceGatewayPublic);
        }

        if (req.body.wasEverPublished !== undefined) {
            hiringRequest.wasEverPublished = Boolean(req.body.wasEverPublished);
        }

        if (Array.isArray(req.body.assignedUsers)) {
            hiringRequest.assignedUsers = req.body.assignedUsers;
        }

        if (Array.isArray(req.body.analyticsViewers)) {
            hiringRequest.analyticsViewers = req.body.analyticsViewers;
        }

        if (jdFileUrl !== undefined) hiringRequest.jdFileUrl = jdFileUrl;
        if (jdPublicId !== undefined) hiringRequest.jdPublicId = jdPublicId;
        if (jdText !== undefined) hiringRequest.jdText = jdText;
        if (remarks !== undefined) hiringRequest.remarks = remarks;

        if (recruitmentPhases && Array.isArray(recruitmentPhases)) {
            const existingPhasesMap = new Map();
            (hiringRequest.recruitmentPhases || []).forEach(phase => {
                if (phase && phase.phaseId) {
                    existingPhasesMap.set(phase.phaseId, phase);
                }
            });

            hiringRequest.recruitmentPhases = recruitmentPhases.map((phase, index) => {
                const phaseId = phase.phaseId || `phase_${Date.now()}_${index}`;
                const existingPhase = existingPhasesMap.get(phaseId);
                const isCustomPhase = phase.isCustomPhase !== undefined ? Boolean(phase.isCustomPhase) : Boolean(existingPhase?.isCustomPhase);

                return {
                    ...phase,
                    phaseId,
                    order: phase.order !== undefined ? Number(phase.order) : index + 1,
                    isCustomPhase,
                    isSystemDefault: isCustomPhase ? false : (phase.isSystemDefault !== undefined ? Boolean(phase.isSystemDefault) : (existingPhase?.isSystemDefault ?? true)),
                    subPhases: (phase.subPhases || []).map((subPhase, subIndex) => {
                        const subPhaseId = subPhase.subPhaseId || `sub_${Date.now()}_${subIndex}`;
                        const existingSubPhase = existingPhase?.subPhases?.find(sp => sp.subPhaseId === subPhaseId);
                        const isCustomSubPhase = subPhase.isCustomSubPhase !== undefined ? Boolean(subPhase.isCustomSubPhase) : Boolean(existingSubPhase?.isCustomSubPhase);

                        return {
                            ...subPhase,
                            subPhaseId,
                            order: subPhase.order !== undefined ? Number(subPhase.order) : subIndex + 1,
                            isCustomSubPhase,
                            isSystemDefault: isCustomSubPhase ? false : (subPhase.isSystemDefault !== undefined ? Boolean(subPhase.isSystemDefault) : (existingSubPhase?.isSystemDefault ?? true))
                        };
                    })
                };
            });
        }

        const isSubmit = parseBooleanQueryValue(req.query.submit);

        if (isSubmit === false || status === 'Draft') {
            hiringRequest.status = 'Draft';
        } else if (isSubmit === true || (hiringRequest.status === 'Draft' && !status)) {
            const rawWorkflowId = req.body.workflowId || hiringRequest.workflowId;
            let workflow = null;
            if (rawWorkflowId && mongoose.Types.ObjectId.isValid(rawWorkflowId)) {
                workflow = await ApprovalWorkflow.findOne({
                    _id: rawWorkflowId,
                    companyId: req.companyId,
                    isActive: true
                });
            }
            if (!workflow) {
                workflow = await ApprovalWorkflow.findOne({
                    companyId: req.companyId,
                    module: { $in: ['TA', 'talent_acquisition'] },
                    isActive: true
                });
            }

            hiringRequest.status = 'Pending Approval';
            hiringRequest.currentApprovalLevel = 1;

            if (workflow && Array.isArray(workflow.levels) && workflow.levels.length > 0) {
                hiringRequest.workflowId = workflow._id;
                hiringRequest.approvalChain = workflow.levels.map((lvl, index) => {
                    const approverList = (Array.isArray(lvl.approvers) && lvl.approvers.length > 0)
                        ? lvl.approvers
                        : (lvl.specificUser ? [lvl.specificUser] : []);
                    return {
                        level: lvl.levelCheck || (index + 1),
                        role: lvl.role,
                        approvers: approverList,
                        specificApprover: approverList[0] || lvl.specificUser || null,
                        status: 'Pending'
                    };
                });
            } else if (req.body.approvalChain && Array.isArray(req.body.approvalChain) && req.body.approvalChain.length > 0) {
                hiringRequest.approvalChain = req.body.approvalChain.map((approver, index) => {
                    const specApp = approver.userId || approver.specificApprover || null;
                    const approverList = (Array.isArray(approver.approvers) && approver.approvers.length > 0)
                        ? approver.approvers
                        : (specApp ? [specApp] : []);
                    return {
                        level: approver.level || (index + 1),
                        specificApprover: specApp,
                        approvers: approverList,
                        status: 'Pending'
                    };
                });
            } else {
                const defaultApprover = hiringRequest.ownership?.hiringManager || req.user._id;
                hiringRequest.approvalChain = [{
                    level: 1,
                    specificApprover: defaultApprover,
                    approvers: [defaultApprover],
                    status: 'Pending'
                }];
            }
        } else if (status && ['Pending Approval', 'Approved', 'Rejected', 'Closed', 'On_Hold'].includes(status)) {
            hiringRequest.status = status;
        }

        await hiringRequest.save();

        const populatedRequest = await populateFullHiringRequestDoc(
            HiringRequest.findOne({ _id: hiringRequest._id, companyId: req.companyId })
        );

        res.json({
            message: 'Hiring request updated successfully',
            hiringRequest: populatedRequest || hiringRequest
        });
    } catch (error) {
        console.error('Error updating hiring request:', error);
        res.status(500).json({ message: 'Failed to update hiring request', error: error.message });
    }
};

exports.deleteHiringRequest = async (req, res) => {
    try {
        const hiringRequest = await HiringRequest.findOne({
            _id: req.params.id,
            companyId: req.companyId
        });

        if (!hiringRequest) {
            return res.status(404).json({ message: 'Hiring request not found' });
        }

        const hasAccess = await canAccessHiringRequest(hiringRequest, req.companyId, req.user);
        if (!hasAccess) {
            return res.status(403).json({ message: 'Forbidden: You do not have permission to delete this hiring request' });
        }

        await HiringRequest.deleteOne({ _id: req.params.id });

        res.json({ message: 'Hiring request deleted successfully' });
    } catch (error) {
        console.error('Error deleting hiring request:', error);
        res.status(500).json({ message: 'Failed to delete hiring request', error: error.message });
    }
};

exports.approveHiringRequest = async (req, res) => {
    try {
        const { remarks } = req.body;
        const userId = req.user._id;

        const hiringRequest = await HiringRequest.findOne({
            _id: req.params.id,
            companyId: req.companyId
        });

        if (!hiringRequest) {
            return res.status(404).json({ message: 'Hiring request not found' });
        }

        if (hiringRequest.status !== 'Pending Approval') {
            return res.status(400).json({ message: 'Hiring request is not pending approval' });
        }

        const currentLevel = hiringRequest.currentApprovalLevel;
        const currentLevelObj = hiringRequest.approvalChain.find(item => item.level === currentLevel);

        if (!currentLevelObj) {
            return res.status(400).json({ message: 'Invalid approval level' });
        }

        currentLevelObj.status = 'Approved';
        currentLevelObj.actionBy = userId;
        currentLevelObj.approvedBy = userId;
        currentLevelObj.actionDate = new Date();
        currentLevelObj.date = new Date();
        currentLevelObj.remarks = remarks || '';
        currentLevelObj.comments = remarks || '';

        const hasNextLevel = hiringRequest.approvalChain.some(item => item.level === currentLevel + 1);

        const io = req.app.get('io');

        if (hasNextLevel) {
            hiringRequest.currentApprovalLevel = currentLevel + 1;

            const nextLevel = hiringRequest.approvalChain.find(item => item.level === currentLevel + 1);
            let nextApproverUserIds = [];

            if (nextLevel?.specificApprover) {
                nextApproverUserIds.push(nextLevel.specificApprover);
            } else if (nextLevel?.approverRole) {
                const usersWithRole = await User.find({
                    companyId: req.companyId,
                    roles: nextLevel.approverRole,
                    isActive: true
                }).select('_id');
                nextApproverUserIds = usersWithRole.map(u => u._id);
            }

            const reqTitle = hiringRequest.roleDetails?.title || hiringRequest.roleDetails?.jobTitle || 'Requisition';

            for (const nextUserId of nextApproverUserIds) {
                await NotificationService.createNotification(io, {
                    user: nextUserId,
                    companyId: req.companyId,
                    preferenceKey: 'ta_hiring_request_pending',
                    title: 'Hiring Request Approval Needed',
                    message: `Hiring Request (${hiringRequest.requestId} - ${reqTitle}) requires your level ${nextLevel.level} approval.`,
                    type: 'Approval',
                    link: `/talent-acquisition/hiring-requests/${hiringRequest._id}`,
                    origin: req.headers.origin
                });
            }
        } else {
            hiringRequest.status = 'Approved';
            if (hiringRequest.isPublic && hiringRequest.previousRequestId) {
                const prevId = hiringRequest.previousRequestId._id || hiringRequest.previousRequestId;
                await HiringRequest.findByIdAndUpdate(prevId, {
                    isPublic: false,
                    isJobVisible: false,
                    isResourceGatewayPublic: false
                });
            }
            const reqTitle = hiringRequest.roleDetails?.title || hiringRequest.roleDetails?.jobTitle || 'Requisition';

            await NotificationService.createNotification(io, {
                user: hiringRequest.requestor || hiringRequest.createdBy,
                companyId: req.companyId,
                preferenceKey: 'ta_hiring_request_approved',
                title: 'Hiring Request Approved!',
                message: `Your Hiring Request (${hiringRequest.requestId} - ${reqTitle}) has been fully approved.`,
                type: 'Success',
                link: `/talent-acquisition/hiring-requests/${hiringRequest._id}`,
                origin: req.headers.origin
            });
        }

        await hiringRequest.save();

        const populatedRequest = await populateFullHiringRequestDoc(
            HiringRequest.findOne({ _id: hiringRequest._id, companyId: req.companyId })
        );

        res.json({
            message: hasNextLevel ? 'Approved level. Moved to next level.' : 'Hiring request fully approved.',
            hiringRequest: populatedRequest || hiringRequest
        });

    } catch (error) {
        console.error('Error approving hiring request:', error);
        res.status(500).json({ message: 'Failed to approve hiring request', error: error.message });
    }
};

exports.rejectHiringRequest = async (req, res) => {
    try {
        const { remarks } = req.body;
        const userId = req.user._id;

        const hiringRequest = await HiringRequest.findOne({
            _id: req.params.id,
            companyId: req.companyId
        });

        if (!hiringRequest) {
            return res.status(404).json({ message: 'Hiring request not found' });
        }

        if (hiringRequest.status !== 'Pending Approval') {
            return res.status(400).json({ message: 'Hiring request is not pending approval' });
        }

        const evaluation = await evaluateHiringRequestRejectionAction({
            companyId: req.companyId,
            user: req.user,
            hiringRequest
        });

        if (!evaluation.canReject) {
            return res.status(403).json({
                message: evaluation.reason || 'Forbidden: You do not have permission to reject this hiring request'
            });
        }

        const activeLevel = evaluation.activeLevel;

        const targetLevelObj = activeLevel
            ? hiringRequest.approvalChain.find(item => item.level === activeLevel)
            : null;

        if (targetLevelObj) {
            targetLevelObj.status = 'Rejected';
            targetLevelObj.actionBy = userId;
            targetLevelObj.approvedBy = userId;
            targetLevelObj.actionDate = new Date();
            targetLevelObj.date = new Date();
            targetLevelObj.remarks = remarks || '';
            targetLevelObj.comments = remarks || '';
        }

        hiringRequest.status = 'Rejected';
        await hiringRequest.save();

        const io = req.app.get('io');
        await NotificationService.createNotification(io, {
            user: hiringRequest.requestor,
            companyId: req.companyId,
            preferenceKey: 'ta_hiring_request_rejected',
            title: 'Hiring Request Rejected',
            message: `Your Hiring Request (${hiringRequest.requestId} - ${hiringRequest.roleDetails.jobTitle}) was rejected. Remarks: ${remarks || 'None'}`,
            type: 'Warning',
            link: `/talent-acquisition/hiring-requests/${hiringRequest._id}`,
            origin: req.headers.origin
        });

        res.json({
            message: 'Hiring request rejected successfully',
            hiringRequest
        });

    } catch (error) {
        console.error('Error rejecting hiring request:', error);
        res.status(500).json({ message: 'Failed to reject hiring request', error: error.message });
    }
};

exports.closeHiringRequest = async (req, res) => {
    try {
        const hiringRequest = await HiringRequest.findOne({
            _id: req.params.id,
            companyId: req.companyId
        });

        if (!hiringRequest) {
            return res.status(404).json({ message: 'Hiring request not found' });
        }

        const hasAccess = await canAccessHiringRequest(hiringRequest, req.companyId, req.user);
        if (!hasAccess) {
            return res.status(403).json({ message: 'Forbidden: You do not have permission to close this hiring request' });
        }

        const { mode, closeCount, unpublishFromJobBoard } = req.body;

        if (unpublishFromJobBoard) {
            hiringRequest.isPublic = false;
            hiringRequest.isJobVisible = false;
            hiringRequest.isResourceGatewayPublic = false;
        }

        if (!hiringRequest.hiringDetails) {
            hiringRequest.hiringDetails = {};
        }

        const openPositions = Math.max(Number(hiringRequest.hiringDetails.openPositions) || 0, 0);
        const closedPositions = Math.max(Number(hiringRequest.hiringDetails.closedPositions) || 0, 0);
        const originalPositions = Math.max(Number(hiringRequest.hiringDetails.originalOpenPositions) || 0, openPositions + closedPositions, 1);

        if (mode === 'partial') {
            const countToClose = Math.min(Math.max(Number(closeCount) || 1, 1), openPositions);
            const newOpenPositions = Math.max(openPositions - countToClose, 0);
            const newClosedPositions = closedPositions + countToClose;

            hiringRequest.hiringDetails.openPositions = newOpenPositions;
            hiringRequest.hiringDetails.closedPositions = newClosedPositions;
            hiringRequest.hiringDetails.originalOpenPositions = originalPositions;

            if (newOpenPositions === 0) {
                hiringRequest.status = 'Closed';
                if (!hiringRequest.closedAt) {
                    hiringRequest.closedAt = new Date();
                }
            }
        } else {
            hiringRequest.hiringDetails.openPositions = 0;
            hiringRequest.hiringDetails.closedPositions = originalPositions;
            hiringRequest.hiringDetails.originalOpenPositions = originalPositions;
            hiringRequest.status = 'Closed';
            if (!hiringRequest.closedAt) {
                hiringRequest.closedAt = new Date();
            }
        }

        await hiringRequest.save();

        const populatedRequest = await populateFullHiringRequestDoc(
            HiringRequest.findOne({ _id: hiringRequest._id, companyId: req.companyId })
        );

        res.json({ message: 'Hiring request closed successfully', hiringRequest: populatedRequest || hiringRequest });
    } catch (error) {
        console.error('Error closing hiring request:', error);
        res.status(500).json({ message: 'Failed to close hiring request', error: error.message });
    }
};

exports.toggleJobVisibility = async (req, res) => {
    try {
        const rawVal = req.body.isJobVisible !== undefined
            ? req.body.isJobVisible
            : (req.body.isPublic !== undefined ? req.body.isPublic : req.body.isResourceGatewayPublic);

        const isJobVisible = parseBooleanQueryValue(rawVal) ?? (typeof rawVal === 'boolean' ? rawVal : Boolean(rawVal));

        const hiringRequest = await HiringRequest.findOne({
            _id: req.params.id,
            companyId: req.companyId
        });

        if (!hiringRequest) {
            return res.status(404).json({ message: 'Hiring request not found' });
        }

        const hasAccess = await canAccessHiringRequest(hiringRequest, req.companyId, req.user);
        if (!hasAccess) {
            return res.status(403).json({ message: 'Forbidden: You do not have permission to update this hiring request' });
        }

        if (req.body.isPublic !== undefined || req.body.isJobVisible !== undefined) {
            hiringRequest.isPublic = isJobVisible;
            hiringRequest.isJobVisible = isJobVisible;
            if (isJobVisible) {
                hiringRequest.wasEverPublished = true;
                if (hiringRequest.previousRequestId) {
                    const prevId = hiringRequest.previousRequestId._id || hiringRequest.previousRequestId;
                    await HiringRequest.findByIdAndUpdate(prevId, { isPublic: false, isJobVisible: false });
                }
            } else {
                if (hiringRequest.previousRequestId) {
                    const prevId = hiringRequest.previousRequestId._id || hiringRequest.previousRequestId;
                    await HiringRequest.findByIdAndUpdate(prevId, { isPublic: false, isJobVisible: false });
                }
                if (hiringRequest.reopenedToId) {
                    const reopenedId = hiringRequest.reopenedToId._id || hiringRequest.reopenedToId;
                    await HiringRequest.findByIdAndUpdate(reopenedId, { isPublic: false, isJobVisible: false });
                }
            }
        }

        if (req.body.isResourceGatewayPublic !== undefined) {
            const isRgPublic = parseBooleanQueryValue(req.body.isResourceGatewayPublic) ?? Boolean(req.body.isResourceGatewayPublic);
            if (isRgPublic) {
                const company = req.company || await Company.findById(req.companyId).select('settings.careers').lean();
                if (!company?.settings?.careers?.enableResourceGatewayPublishing) {
                    return res.status(403).json({
                        message: 'Resource Gateway publishing is not enabled for this company. Please contact Super Admin.'
                    });
                }
            }
            hiringRequest.isResourceGatewayPublic = isRgPublic;
            if (isRgPublic) {
                hiringRequest.wasEverPublished = true;
                if (hiringRequest.previousRequestId) {
                    const prevId = hiringRequest.previousRequestId._id || hiringRequest.previousRequestId;
                    await HiringRequest.findByIdAndUpdate(prevId, { isResourceGatewayPublic: false });
                }
            } else {
                if (hiringRequest.previousRequestId) {
                    const prevId = hiringRequest.previousRequestId._id || hiringRequest.previousRequestId;
                    await HiringRequest.findByIdAndUpdate(prevId, { isResourceGatewayPublic: false });
                }
                if (hiringRequest.reopenedToId) {
                    const reopenedId = hiringRequest.reopenedToId._id || hiringRequest.reopenedToId;
                    await HiringRequest.findByIdAndUpdate(reopenedId, { isResourceGatewayPublic: false });
                }
            }
        }

        await hiringRequest.save();

        const populatedRequest = await populateFullHiringRequestDoc(
            HiringRequest.findOne({ _id: hiringRequest._id, companyId: req.companyId })
        );

        const company = req.company || await Company.findById(req.companyId).select('settings.careers').lean();
        const isRgEnabled = Boolean(company?.settings?.careers?.enableResourceGatewayPublishing);
        const resDoc = populatedRequest?.toObject ? populatedRequest.toObject() : (populatedRequest || hiringRequest);
        resDoc.isResourceGatewayEnabledForCompany = isRgEnabled;

        let actionMsg;
        if (req.body.isResourceGatewayPublic !== undefined && req.body.isPublic === undefined && req.body.isJobVisible === undefined) {
            actionMsg = `Job ${hiringRequest.isResourceGatewayPublic ? 'published to' : 'removed from'} Resource Gateway successfully`;
        } else if (req.body.isPublic !== undefined || req.body.isJobVisible !== undefined) {
            actionMsg = `Job visibility ${isJobVisible ? 'enabled' : 'disabled'} successfully`;
        } else {
            actionMsg = 'Job visibility updated successfully';
        }

        res.json({
            message: actionMsg,
            hiringRequest: resDoc,
            job: resDoc
        });
    } catch (error) {
        console.error('Error toggling job visibility:', error);
        res.status(500).json({ message: 'Failed to toggle job visibility', error: error.message });
    }
};

exports.uploadJDFile = async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ message: 'No file uploaded' });
        }

        res.status(200).json({
            message: 'JD file uploaded successfully',
            url: req.file.path,
            publicId: req.file.filename
        });
    } catch (error) {
        console.error('Error uploading JD file:', error);
        res.status(500).json({ message: 'Failed to upload JD file', error: error.message });
    }
};

// ── Cross-Tenant Sharing Helper & Handlers ──────────────────────────────────
const resolveTargetTenant = async (inputUrl) => {
    if (!inputUrl || typeof inputUrl !== 'string' || !inputUrl.trim()) {
        throw new Error('Please provide a valid workspace URL or subdomain (e.g. rg.talentcio.in or rg)');
    }

    let cleaned = inputUrl.trim().toLowerCase();
    cleaned = cleaned.replace(/^https?:\/\//, ''); // strip protocol
    cleaned = cleaned.split('/')[0];               // strip path
    cleaned = cleaned.split(':')[0];               // strip port

    let targetSubdomain = '';
    const parts = cleaned.split('.');

    if (parts.length === 1) {
        // e.g. "rg"
        targetSubdomain = parts[0];
    } else if (cleaned.endsWith('localhost')) {
        // e.g. "rg.localhost"
        targetSubdomain = parts[0] !== 'localhost' ? parts[0] : '';
    } else if (cleaned.endsWith('vercel.app')) {
        // e.g. "telentcio.vercel.app"
        targetSubdomain = cleaned.replace(/\.vercel\.app$/, '');
    } else {
        // e.g. "rg.talentcio.in" or "rg.talentcio.com"
        targetSubdomain = parts[0];
    }

    if (!targetSubdomain) {
        throw new Error(`Unable to extract workspace subdomain from '${inputUrl}'`);
    }

    // Lookup target company in DB
    const targetCompany = await Company.findOne({
        $or: [
            { subdomain: targetSubdomain },
            { subdomain: cleaned },
            { allowedDomains: cleaned }
        ]
    }).select('_id name subdomain email status settings.logo').lean();

    if (!targetCompany) {
        // Fallback: search by company name
        const escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const nameMatch = await Company.findOne({
            name: new RegExp(`^${escapeRegex(targetSubdomain)}$`, 'i')
        }).select('_id name subdomain email status settings.logo').lean();

        if (nameMatch) {
            return {
                company: nameMatch,
                subdomain: nameMatch.subdomain,
                tenantUrl: cleaned
            };
        }

        throw new Error(`No workspace found for '${inputUrl}'. Please verify the tenant URL.`);
    }

    return {
        company: targetCompany,
        subdomain: targetCompany.subdomain,
        tenantUrl: cleaned
    };
};

/**
 * Share Requisition with another workspace tenant
 * POST /ta/hiring-request/:id/share
 * Body: { targetUrl: 'rg.talentcio.in', shareType: 'phase1' | 'phase2' | 'public_applications' | 'all' }
 */
exports.shareHiringRequest = async (req, res) => {
    try {
        const { id } = req.params;
        const {
            targetUrl,
            shareType = 'all',
            accessLevel = 'full_access',
            segregateTenantData,
            allowDuplicateCandidates
        } = req.body;

        const allowedShareTypes = ['phase1', 'phase2', 'public_applications', 'all'];
        if (!allowedShareTypes.includes(shareType)) {
            return res.status(400).json({
                message: `Invalid share option. Allowed options are: ${allowedShareTypes.join(', ')}`
            });
        }

        const hiringRequest = await HiringRequest.findOne({
            _id: id,
            companyId: req.companyId
        });

        if (!hiringRequest) {
            return res.status(404).json({
                message: 'Hiring request not found or you are not the owning workspace of this requisition'
            });
        }

        const sourceCompany = req.company || await Company.findById(req.companyId).select('settings.careers name').lean();
        if (!sourceCompany?.settings?.careers?.enableCrossTenantSharing) {
            return res.status(403).json({
                message: 'Cross-tenant sharing is disabled for your workspace. Please contact Super Admin to enable this feature.'
            });
        }

        const { company: targetCompany, subdomain: targetSubdomain, tenantUrl } = await resolveTargetTenant(targetUrl);

        if (String(targetCompany._id) === String(req.companyId)) {
            return res.status(400).json({
                message: 'Cannot share requisition with your own workspace'
            });
        }

        if (targetCompany.status === 'Suspended') {
            return res.status(400).json({
                message: `Workspace '${targetCompany.name}' is currently suspended`
            });
        }

        if (!Array.isArray(hiringRequest.sharedTenants)) {
            hiringRequest.sharedTenants = [];
        }

        if (segregateTenantData !== undefined || allowDuplicateCandidates !== undefined) {
            hiringRequest.sharingSettings = {
                segregateTenantData: segregateTenantData !== undefined
                    ? Boolean(segregateTenantData)
                    : Boolean(hiringRequest.sharingSettings?.segregateTenantData),
                allowDuplicateCandidates: allowDuplicateCandidates !== undefined
                    ? Boolean(allowDuplicateCandidates)
                    : Boolean(hiringRequest.sharingSettings?.allowDuplicateCandidates)
            };
        }

        const existingIndex = hiringRequest.sharedTenants.findIndex(
            st => String(st.companyId) === String(targetCompany._id)
        );

        const selectedAccessLevel = accessLevel === 'view_only' ? 'view_only' : 'full_access';

        if (existingIndex >= 0) {
            hiringRequest.sharedTenants[existingIndex].shareType = shareType;
            hiringRequest.sharedTenants[existingIndex].accessLevel = selectedAccessLevel;
            hiringRequest.sharedTenants[existingIndex].tenantUrl = tenantUrl;
            hiringRequest.sharedTenants[existingIndex].tenantName = targetCompany.name;
            hiringRequest.sharedTenants[existingIndex].tenantSubdomain = targetSubdomain;
            hiringRequest.sharedTenants[existingIndex].sharedAt = new Date();
            hiringRequest.sharedTenants[existingIndex].sharedBy = req.user._id;
            if (hiringRequest.sharedTenants[existingIndex].status === 'Rejected') {
                hiringRequest.sharedTenants[existingIndex].status = 'Pending';
                hiringRequest.sharedTenants[existingIndex].assignedClient = '';
                hiringRequest.sharedTenants[existingIndex].assignedClientId = null;
                hiringRequest.sharedTenants[existingIndex].respondedBy = null;
                hiringRequest.sharedTenants[existingIndex].respondedAt = null;
            }
        } else {
            hiringRequest.sharedTenants.push({
                companyId: targetCompany._id,
                tenantSubdomain: targetSubdomain,
                tenantName: targetCompany.name,
                tenantUrl,
                shareType,
                accessLevel: selectedAccessLevel,
                status: 'Pending',
                sharedBy: req.user._id,
                sharedAt: new Date()
            });
        }

        await hiringRequest.save();

        // Notify target workspace admins / TA managers about the incoming shared requisition request
        try {
            const io = req.app ? req.app.get('io') : null;
            const roleTitle = hiringRequest.roleDetails?.title || hiringRequest.roleDetails?.jobTitle || 'Untitled Position';
            const targetUsers = await User.find({
                companyId: targetCompany._id,
                isActive: true,
                isDeleted: { $ne: true }
            })
                .populate({
                    path: 'roles',
                    select: 'name isSystem permissions',
                    populate: { path: 'permissions', select: 'key' }
                })
                .select('_id isAdmin roles')
                .lean();

            const taAdminUserIds = targetUsers
                .filter((u) => {
                    if (u.isAdmin) return true;
                    return (u.roles || []).some((role) => {
                        if (role?.isSystem || ['Admin', 'Super Admin', 'System Admin'].includes(role?.name)) {
                            return true;
                        }
                        return (role?.permissions || []).some((p) =>
                            ['*', 'ta.manage', 'ta.requisition.manage.all', 'ta.hiring_request.manage', 'ta.create'].includes(p?.key)
                        );
                    });
                })
                .map((u) => u._id);

            const recipientIds = taAdminUserIds.length > 0
                ? taAdminUserIds
                : targetUsers.slice(0, 10).map((u) => u._id);

            if (recipientIds.length > 0) {
                await NotificationService.createManyNotifications(
                    io,
                    recipientIds.map((uid) => ({
                        user: uid,
                        companyId: targetCompany._id,
                        preferenceKey: 'ta_shared_requisition_received',
                        title: 'New Shared Requisition Request',
                        message: `${sourceCompany?.name || 'A partner workspace'} shared requisition ${hiringRequest.requestId} (${roleTitle}) with your workspace. Accept and assign a client or deny it from the TA Overview.`,
                        type: 'Action',
                        link: '/ta?tab=overview',
                        origin: req.headers?.origin || '',
                        metadata: {
                            hiringRequestId: hiringRequest._id,
                            requestId: hiringRequest.requestId,
                            sourceCompanyId: req.companyId
                        }
                    }))
                );
            }
        } catch (notifErr) {
            console.error('Failed to send shared requisition notification:', notifErr);
        }

        const updatedShares = await HiringRequest.findById(id)
            .select('sharedTenants sharingSettings')
            .populate('sharedTenants.companyId', 'name subdomain email settings.logo')
            .populate('sharedTenants.sharedBy', 'firstName lastName email')
            .lean();

        res.json({
            message: `Requisition successfully shared with ${targetCompany.name} (${targetSubdomain})`,
            sharedTenants: updatedShares?.sharedTenants || hiringRequest.sharedTenants,
            sharingSettings: {
                segregateTenantData: Boolean(updatedShares?.sharingSettings?.segregateTenantData),
                allowDuplicateCandidates: Boolean(updatedShares?.sharingSettings?.allowDuplicateCandidates)
            }
        });
    } catch (error) {
        console.error('Error sharing hiring request:', error);
        res.status(400).json({ message: error.message || 'Failed to share hiring request' });
    }
};

/**
 * Get current shared workspaces for a requisition
 * GET /ta/hiring-request/:id/shares
 */
exports.getHiringRequestShares = async (req, res) => {
    try {
        const { id } = req.params;
        const hiringRequest = await HiringRequest.findOne({
            _id: id,
            companyId: req.companyId
        })
            .select('sharedTenants sharingSettings requestId roleDetails')
            .populate('sharedTenants.companyId', 'name subdomain email settings.logo')
            .populate('sharedTenants.sharedBy', 'firstName lastName email')
            .lean();

        if (!hiringRequest) {
            return res.status(404).json({ message: 'Hiring request not found' });
        }

        res.json({
            sharedTenants: hiringRequest.sharedTenants || [],
            sharingSettings: {
                segregateTenantData: Boolean(hiringRequest.sharingSettings?.segregateTenantData),
                allowDuplicateCandidates: Boolean(hiringRequest.sharingSettings?.allowDuplicateCandidates)
            }
        });
    } catch (error) {
        console.error('Error fetching requisition shares:', error);
        res.status(500).json({ message: 'Failed to fetch shares', error: error.message });
    }
};

/**
 * Revoke workspace access to a requisition
 * DELETE /ta/hiring-request/:id/share/:targetCompanyId
 */
exports.removeHiringRequestShare = async (req, res) => {
    try {
        const { id, targetCompanyId } = req.params;

        const hiringRequest = await HiringRequest.findOne({
            _id: id,
            companyId: req.companyId
        });

        if (!hiringRequest) {
            return res.status(404).json({ message: 'Hiring request not found or not owned by your workspace' });
        }

        hiringRequest.sharedTenants = (hiringRequest.sharedTenants || []).filter(
            st => String(st.companyId) !== String(targetCompanyId)
        );

        await hiringRequest.save();

        res.json({
            message: 'Sharing access revoked successfully',
            sharedTenants: hiringRequest.sharedTenants
        });
    } catch (error) {
        console.error('Error removing requisition share:', error);
        res.status(500).json({ message: 'Failed to revoke share access', error: error.message });
    }
};

/**
 * Update share scope for a tenant
 * PUT /ta/hiring-request/:id/share/:targetCompanyId
 * Body: { shareType: 'phase1' | 'phase2' | 'public_applications' | 'all' }
 */
exports.updateHiringRequestShare = async (req, res) => {
    try {
        const { id, targetCompanyId } = req.params;
        const { shareType, accessLevel, segregateTenantData, allowDuplicateCandidates } = req.body;

        const allowedShareTypes = ['phase1', 'phase2', 'public_applications', 'all'];
        if (shareType && !allowedShareTypes.includes(shareType)) {
            return res.status(400).json({
                message: `Invalid share option. Allowed options are: ${allowedShareTypes.join(', ')}`
            });
        }

        const allowedAccessLevels = ['view_only', 'full_access'];
        if (accessLevel && !allowedAccessLevels.includes(accessLevel)) {
            return res.status(400).json({
                message: `Invalid access level. Allowed options are: ${allowedAccessLevels.join(', ')}`
            });
        }

        const hiringRequest = await HiringRequest.findOne({
            _id: id,
            companyId: req.companyId
        });

        if (!hiringRequest) {
            return res.status(404).json({ message: 'Hiring request not found' });
        }

        const shareItem = (hiringRequest.sharedTenants || []).find(
            st => String(st.companyId) === String(targetCompanyId)
        );

        if (!shareItem) {
            return res.status(404).json({ message: 'This workspace does not currently have shared access' });
        }

        if (shareType) shareItem.shareType = shareType;
        if (accessLevel) shareItem.accessLevel = accessLevel;
        shareItem.sharedAt = new Date();
        shareItem.sharedBy = req.user._id;

        if (segregateTenantData !== undefined || allowDuplicateCandidates !== undefined) {
            hiringRequest.sharingSettings = {
                segregateTenantData: segregateTenantData !== undefined
                    ? Boolean(segregateTenantData)
                    : Boolean(hiringRequest.sharingSettings?.segregateTenantData),
                allowDuplicateCandidates: allowDuplicateCandidates !== undefined
                    ? Boolean(allowDuplicateCandidates)
                    : Boolean(hiringRequest.sharingSettings?.allowDuplicateCandidates)
            };
        }

        await hiringRequest.save();

        // Notify target workspace admins / TA managers about the incoming shared requisition request
        try {
            const io = req.app ? req.app.get('io') : null;
            const roleTitle = hiringRequest.roleDetails?.title || hiringRequest.roleDetails?.jobTitle || 'Untitled Position';
            const targetUsers = await User.find({
                companyId: targetCompany._id,
                isActive: true,
                isDeleted: { $ne: true }
            })
                .populate({
                    path: 'roles',
                    select: 'name isSystem permissions',
                    populate: { path: 'permissions', select: 'key' }
                })
                .select('_id isAdmin roles')
                .lean();

            const taAdminUserIds = targetUsers
                .filter((u) => {
                    if (u.isAdmin) return true;
                    return (u.roles || []).some((role) => {
                        if (role?.isSystem || ['Admin', 'Super Admin', 'System Admin'].includes(role?.name)) {
                            return true;
                        }
                        return (role?.permissions || []).some((p) =>
                            ['*', 'ta.manage', 'ta.requisition.manage.all', 'ta.hiring_request.manage', 'ta.create'].includes(p?.key)
                        );
                    });
                })
                .map((u) => u._id);

            const recipientIds = taAdminUserIds.length > 0
                ? taAdminUserIds
                : targetUsers.slice(0, 10).map((u) => u._id);

            if (recipientIds.length > 0) {
                await NotificationService.createManyNotifications(
                    io,
                    recipientIds.map((uid) => ({
                        user: uid,
                        companyId: targetCompany._id,
                        preferenceKey: 'ta_shared_requisition_received',
                        title: 'New Shared Requisition Request',
                        message: `${sourceCompany?.name || 'A partner workspace'} shared requisition ${hiringRequest.requestId} (${roleTitle}) with your workspace. Accept and assign a client or deny it from the TA Overview.`,
                        type: 'Action',
                        link: '/ta?tab=overview',
                        origin: req.headers?.origin || '',
                        metadata: {
                            hiringRequestId: hiringRequest._id,
                            requestId: hiringRequest.requestId,
                            sourceCompanyId: req.companyId
                        }
                    }))
                );
            }
        } catch (notifErr) {
            console.error('Failed to send shared requisition notification:', notifErr);
        }

        const updatedShares = await HiringRequest.findById(id)
            .select('sharedTenants sharingSettings')
            .populate('sharedTenants.companyId', 'name subdomain email settings.logo')
            .populate('sharedTenants.sharedBy', 'firstName lastName email')
            .lean();

        res.json({
            message: 'Share settings updated successfully',
            sharedTenants: updatedShares?.sharedTenants || hiringRequest.sharedTenants,
            sharingSettings: {
                segregateTenantData: Boolean(updatedShares?.sharingSettings?.segregateTenantData),
                allowDuplicateCandidates: Boolean(updatedShares?.sharingSettings?.allowDuplicateCandidates)
            }
        });
    } catch (error) {
        console.error('Error updating requisition share:', error);
        res.status(500).json({ message: 'Failed to update share scope', error: error.message });
    }
};

/**
 * Update requisition-wide sharing policy (data segregation & duplicate policy)
 * PUT /ta/hiring-request/:id/sharing-settings
 */
exports.updateHiringRequestSharingSettings = async (req, res) => {
    try {
        const { id } = req.params;
        const { segregateTenantData, allowDuplicateCandidates } = req.body || {};

        const hiringRequest = await HiringRequest.findOne({
            _id: id,
            companyId: req.companyId
        });

        if (!hiringRequest) {
            return res.status(404).json({ message: 'Hiring request not found or not owned by your workspace' });
        }

        hiringRequest.sharingSettings = {
            segregateTenantData: segregateTenantData !== undefined
                ? Boolean(segregateTenantData)
                : Boolean(hiringRequest.sharingSettings?.segregateTenantData),
            allowDuplicateCandidates: allowDuplicateCandidates !== undefined
                ? Boolean(allowDuplicateCandidates)
                : Boolean(hiringRequest.sharingSettings?.allowDuplicateCandidates)
        };

        await hiringRequest.save();

        return res.json({
            message: 'Requisition sharing policy updated',
            sharingSettings: hiringRequest.sharingSettings
        });
    } catch (error) {
        console.error('Error updating sharing settings:', error);
        return res.status(500).json({ message: 'Failed to update sharing settings', error: error.message });
    }
};

/**
 * Get pending cross-tenant shared requisition requests for the current workspace
 * GET /ta/shared-requests/pending
 */
exports.getPendingSharedRequests = async (req, res) => {
    try {
        const pendingDocs = await HiringRequest.find({
            isDeleted: { $ne: true },
            sharedTenants: {
                $elemMatch: {
                    companyId: req.companyId,
                    status: 'Pending'
                }
            }
        })
            .select('requestId client roleDetails hiringDetails requirements status companyId sharedTenants createdAt')
            .populate('companyId', 'name subdomain email settings.logo')
            .populate('sharedTenants.sharedBy', 'firstName lastName email')
            .sort({ updatedAt: -1 })
            .lean();

        const pendingRequests = pendingDocs.map((doc) => {
            const shareEntry = (doc.sharedTenants || []).find(
                (st) => String(st.companyId) === String(req.companyId) && st.status === 'Pending'
            );
            return {
                _id: doc._id,
                requestId: doc.requestId,
                roleTitle: doc.roleDetails?.title || doc.roleDetails?.jobTitle || 'Untitled Position',
                department: doc.roleDetails?.department || '',
                employmentType: doc.roleDetails?.employmentType || '',
                openPositions: doc.hiringDetails?.openPositions ?? 1,
                priority: doc.hiringDetails?.priority || 'Medium',
                location: doc.requirements?.location || '',
                workMode: doc.requirements?.workMode || '',
                status: doc.status,
                originClient: doc.client || '',
                originCompanyName: doc.companyId?.name || '',
                originCompanySubdomain: doc.companyId?.subdomain || '',
                shareType: shareEntry?.shareType || 'all',
                accessLevel: shareEntry?.accessLevel || 'full_access',
                sharedAt: shareEntry?.sharedAt || doc.createdAt,
                sharedBy: shareEntry?.sharedBy || null
            };
        });

        res.json({ pendingRequests });
    } catch (error) {
        console.error('Error fetching pending shared requests:', error);
        res.status(500).json({ message: 'Failed to fetch pending shared requests', error: error.message });
    }
};

/**
 * Accept or deny a cross-tenant shared requisition request
 * POST /ta/hiring-request/:id/respond-share
 * Body: { action: 'accept' | 'reject', clientName?: string, clientId?: string }
 */
exports.respondToSharedRequest = async (req, res) => {
    try {
        const { id } = req.params;
        const { action, clientName, clientId } = req.body;

        if (!['accept', 'reject'].includes(action)) {
            return res.status(400).json({ message: 'Invalid action. Must be "accept" or "reject".' });
        }

        const hiringRequest = await HiringRequest.findOne({
            _id: id,
            isDeleted: { $ne: true },
            sharedTenants: {
                $elemMatch: {
                    companyId: req.companyId
                }
            }
        });

        if (!hiringRequest) {
            return res.status(404).json({ message: 'Shared requisition request not found for this workspace' });
        }

        const shareItem = (hiringRequest.sharedTenants || []).find(
            (st) => String(st.companyId) === String(req.companyId)
        );

        if (!shareItem) {
            return res.status(404).json({ message: 'Shared requisition entry not found' });
        }

        if (action === 'accept') {
            let resolvedClientName = (clientName || '').trim();
            let resolvedClientId = null;

            if (clientId && mongoose.Types.ObjectId.isValid(clientId)) {
                const matchedClient = await Client.findOne({
                    _id: clientId,
                    companyId: req.companyId
                }).select('_id name companyName').lean();
                if (matchedClient) {
                    resolvedClientId = matchedClient._id;
                    if (!resolvedClientName) {
                        resolvedClientName = (matchedClient.name || matchedClient.companyName || '').trim();
                    }
                }
            } else if (resolvedClientName) {
                const escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const matchedClient = await Client.findOne({
                    companyId: req.companyId,
                    $or: [
                        { name: { $regex: new RegExp(`^${escapeRegex(resolvedClientName)}$`, 'i') } },
                        { companyName: { $regex: new RegExp(`^${escapeRegex(resolvedClientName)}$`, 'i') } }
                    ]
                }).select('_id name companyName').lean();
                if (matchedClient) {
                    resolvedClientId = matchedClient._id;
                    resolvedClientName = (matchedClient.name || matchedClient.companyName || resolvedClientName).trim();
                }
            }

            if (!resolvedClientName) {
                return res.status(400).json({ message: 'Please select a client to assign this requisition under.' });
            }

            shareItem.status = 'Accepted';
            shareItem.assignedClient = resolvedClientName;
            shareItem.assignedClientId = resolvedClientId;
            shareItem.assignedUsers = await getClientAssignedUserIds(req.companyId, resolvedClientName);
            shareItem.respondedBy = req.user._id;
            shareItem.respondedAt = new Date();

            await hiringRequest.save();

            try {
                const io = req.app ? req.app.get('io') : null;
                const respondingCompany = await Company.findById(req.companyId).select('name subdomain').lean();
                const actorName = [req.user?.firstName, req.user?.lastName].filter(Boolean).join(' ').trim() || req.user?.email || 'User';
                const roleTitle = hiringRequest.roleDetails?.title || hiringRequest.roleDetails?.jobTitle || 'Untitled Position';
                const recipientIds = [...new Set(
                    [shareItem.sharedBy, hiringRequest.createdBy, hiringRequest.ownership?.hiringManager]
                        .filter(Boolean)
                        .map((idVal) => String(idVal))
                )];

                if (recipientIds.length > 0) {
                    await NotificationService.createManyNotifications(
                        io,
                        recipientIds.map((uid) => ({
                            user: uid,
                            companyId: hiringRequest.companyId,
                            preferenceKey: 'ta_shared_requisition_responded',
                            title: 'Shared Requisition Accepted',
                            message: `${respondingCompany?.name || 'Partner workspace'} (${actorName}) accepted shared requisition ${hiringRequest.requestId} (${roleTitle}) under client "${resolvedClientName}".`,
                            type: 'Success',
                            link: `/ta/view/${hiringRequest._id}`,
                            origin: req.headers?.origin || '',
                            metadata: {
                                hiringRequestId: hiringRequest._id,
                                requestId: hiringRequest.requestId,
                                respondingCompanyId: req.companyId,
                                action: 'accept',
                                assignedClient: resolvedClientName
                            }
                        }))
                    );
                }
            } catch (notifErr) {
                console.error('Failed to send share acceptance notification:', notifErr);
            }

            return res.json({
                message: `Requisition accepted and assigned under client "${resolvedClientName}"`,
                status: 'Accepted',
                assignedClient: resolvedClientName
            });
        }

        shareItem.status = 'Rejected';
        shareItem.respondedBy = req.user._id;
        shareItem.respondedAt = new Date();

        await hiringRequest.save();

        try {
            const io = req.app ? req.app.get('io') : null;
            const respondingCompany = await Company.findById(req.companyId).select('name subdomain').lean();
            const actorName = [req.user?.firstName, req.user?.lastName].filter(Boolean).join(' ').trim() || req.user?.email || 'User';
            const roleTitle = hiringRequest.roleDetails?.title || hiringRequest.roleDetails?.jobTitle || 'Untitled Position';
            const recipientIds = [...new Set(
                [shareItem.sharedBy, hiringRequest.createdBy, hiringRequest.ownership?.hiringManager]
                    .filter(Boolean)
                    .map((idVal) => String(idVal))
            )];

            if (recipientIds.length > 0) {
                await NotificationService.createManyNotifications(
                    io,
                    recipientIds.map((uid) => ({
                        user: uid,
                        companyId: hiringRequest.companyId,
                        preferenceKey: 'ta_shared_requisition_responded',
                        title: 'Shared Requisition Declined',
                        message: `${respondingCompany?.name || 'Partner workspace'} (${actorName}) declined shared requisition ${hiringRequest.requestId} (${roleTitle}).`,
                        type: 'Warning',
                        link: `/ta/view/${hiringRequest._id}`,
                        origin: req.headers?.origin || '',
                        metadata: {
                            hiringRequestId: hiringRequest._id,
                            requestId: hiringRequest.requestId,
                            respondingCompanyId: req.companyId,
                            action: 'reject'
                        }
                    }))
                );
            }
        } catch (notifErr) {
            console.error('Failed to send share rejection notification:', notifErr);
        }

        return res.json({
            message: 'Shared requisition request declined',
            status: 'Rejected'
        });
    } catch (error) {
        console.error('Error responding to shared requisition:', error);
        res.status(500).json({ message: 'Failed to respond to shared requisition', error: error.message });
    }
};
