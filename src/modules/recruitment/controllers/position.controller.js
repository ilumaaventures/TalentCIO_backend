const SequenceCounter = require('../../workflow/sequenceCounter.model');
const User = require('../../user/user.model');
const Client = require('../../client/client.model');
const { HiringRequest } = require('../../talent-acquisition/model/hiringRequest.model');
const LegacyCandidate = require('../../talent-acquisition/model/candidate.model');
const { computeDeterministicScreening } = require('../services/resumeScreeningAi.service');
const { normalizePhoneDigits } = require('../utils/documentTextExtractor');
const { uploadBufferToCloudinary } = require('../../../config/cloudinary');
const { encryptIfNeeded } = require('../../../common/utils/encryption');
const AtsPosition = require('../models/atsPosition.model');
const AtsPositionAssignment = require('../models/atsPositionAssignment.model');
const AtsCandidate = require('../models/atsCandidate.model');
const AtsBucket = require('../models/atsBucket.model');
const AtsIntegrationConfig = require('../models/atsIntegrationConfig.model');
const { extractTextFromBuffer } = require('../utils/documentTextExtractor');
const { parseJobDescription } = require('../services/jdParser.service');
const { applyPublishingChannels } = require('../services/jobPublishing.service');
const { notifyUsers } = require('../services/recruitmentNotification.service');
const { recordAtsActivity } = require('../utils/atsAudit');

const generateCode = async (companyId, key, prefix) => {
    const seq = await SequenceCounter.getNextSequence(companyId, key);
    return `${prefix}-${String(seq).padStart(4, '0')}`;
};

const parseSkillsInput = (val) => {
    if (Array.isArray(val)) return val.map((s) => String(s || '').trim()).filter(Boolean);
    if (typeof val === 'string') return val.split(',').map((s) => s.trim()).filter(Boolean);
    return [];
};

const parseJdFile = async (req, res) => {
    try {
        if (!req.file?.buffer) {
            return res.status(400).json({ message: 'Please upload a JD file (PDF, DOC, DOCX, or TXT).' });
        }

        const rawText = await extractTextFromBuffer(req.file.buffer, req.file.originalname, req.file.mimetype);
        if (!rawText || rawText.trim().length < 15) {
            return res.status(422).json({ message: 'Could not extract readable text from this JD file. You can enter JD details manually.' });
        }

        let fileUrl = '';
        try {
            fileUrl = await uploadBufferToCloudinary(req.file.buffer, req.file.originalname, 'ats_jds');
        } catch (uploadErr) {
            console.warn('[Recruitment JD Upload] Cloudinary upload skipped/failed:', uploadErr.message);
        }

        const parsed = await parseJobDescription({
            companyId: req.companyId,
            rawText,
            fileName: req.file.originalname
        });

        return res.json({
            extracted: parsed,
            jdSource: {
                fileName: req.file.originalname,
                fileUrl,
                mimeType: req.file.mimetype,
                rawText,
                parserMode: parsed.parserMode,
                parserProvider: parsed.parserProvider,
                parsedAt: new Date()
            }
        });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to parse JD file' });
    }
};

const normalizeResumeNotificationSettings = (input = {}) => {
    const enabled = Boolean(input?.enabled);
    const recipientEmail = enabled ? String(input?.recipientEmail || '').trim().toLowerCase() : '';
    return { enabled, recipientEmail };
};

const createPosition = async (req, res) => {
    try {
        const body = req.body || {};
        const title = String(body.title || '').trim();
        if (!title) {
            return res.status(400).json({ message: 'Job Title is required' });
        }

        const positionCode = await generateCode(req.companyId, 'ATS_POSITION', 'RN');
        const positionOwnerId = body.positionOwnerId || req.atsActor.userId;
        if (!positionOwnerId) {
            return res.status(400).json({ message: 'Position Owner is required' });
        }

        let clientName = String(body.clientName || '').trim();
        let clientId = body.clientId || null;
        if (clientId && !clientName) {
            const clientDoc = await Client.findOne({ _id: clientId, companyId: req.companyId }).select('name companyName').lean();
            if (clientDoc) clientName = clientDoc.companyName || clientDoc.name;
        }

        const position = new AtsPosition({
            companyId: req.companyId,
            positionCode,
            title,
            department: String(body.department || '').trim(),
            clientId,
            clientName,
            requiredSkills: parseSkillsInput(body.requiredSkills),
            niceToHaveSkills: parseSkillsInput(body.niceToHaveSkills),
            experienceMin: Number(body.experienceMin || 0),
            experienceMax: body.experienceMax !== '' && body.experienceMax !== null && body.experienceMax !== undefined ? Number(body.experienceMax) : null,
            experienceText: String(body.experienceText || '').trim(),
            location: String(body.location || '').trim(),
            workMode: body.workMode || 'Onsite',
            employmentType: body.employmentType || 'Full-time',
            salaryBudget: body.salaryBudget || {},
            openPositions: Math.max(1, Number(body.openPositions || 1)),
            jobDescription: String(body.jobDescription || ''),
            educationalRequirements: String(body.educationalRequirements || '').trim(),
            additionalRequirements: String(body.additionalRequirements || '').trim(),
            aiPrompt: String(body.aiPrompt || ''),
            interviewQuestions: String(body.interviewQuestions || ''),
            jdSource: body.jdSource || { parserMode: 'manual' },
            positionOwnerId,
            createdBy: req.atsActor.userId,
            priority: body.priority || 'Medium',
            status: body.status === 'Active' ? 'Active' : 'Draft',
            aiScreeningSettings: body.aiScreeningSettings || {},
            resumeNotificationSettings: normalizeResumeNotificationSettings(body.resumeNotificationSettings)
        });

        let publishingResults = null;
        if (body.publishing || body.publishAction) {
            const applied = await applyPublishingChannels({
                position,
                channels: {
                    ...(body.publishing || {}),
                    action: body.publishAction || (body.status === 'Active' ? 'publish' : undefined)
                },
                company: req.company
            });
            publishingResults = applied.results;
        }

        await position.save();

        // Pre-create dedicated Approved Candidate Bucket for this position
        const bucketCode = await generateCode(req.companyId, 'ATS_BUCKET', 'BK');
        const bucket = await AtsBucket.create({
            companyId: req.companyId,
            positionId: position._id,
            bucketCode,
            title: `${position.title} – Shortlisted`,
            createdBy: req.atsActor.userId
        });

        position.bucketId = bucket._id;
        position.bucketCode = bucketCode;
        await position.save();

        await recordAtsActivity({
            companyId: req.companyId,
            positionId: position._id,
            action: 'POSITION_CREATED',
            description: `Created position ${position.title} (${position.positionCode}) with status ${position.status}`,
            actor: req.atsActor,
            metadata: { positionCode, status: position.status }
        });

        const populated = await AtsPosition.findById(position._id)
            .populate('positionOwnerId', 'firstName lastName email')
            .populate('createdBy', 'firstName lastName email')
            .lean();

        return res.status(201).json({ position: populated, publishingResults });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to create job position' });
    }
};

const listPositions = async (req, res) => {
    try {
        const actor = req.atsActor;
        const { status, search, page = 1, limit = 30 } = req.query;

        const filter = { companyId: req.companyId };
        if (status && status !== 'All') {
            filter.status = status;
        }

        if (search) {
            const safe = String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            filter.$or = [
                { title: { $regex: safe, $options: 'i' } },
                { positionCode: { $regex: safe, $options: 'i' } },
                { location: { $regex: safe, $options: 'i' } },
                { clientName: { $regex: safe, $options: 'i' } },
                { requiredSkills: { $regex: safe, $options: 'i' } }
            ];
        }

        // Role-based position visibility scoping
        const isFullScope = ['super_admin', 'recruitment_manager'].includes(actor.atsRole);
        if (!isFullScope) {
            const assignmentQuery = { companyId: req.companyId, status: 'active' };
            if (actor.isVendor) {
                assignmentQuery.vendorAccessId = actor.vendorAccessId;
            } else {
                assignmentQuery.userId = actor.userId;
            }
            const assignments = await AtsPositionAssignment.find(assignmentQuery).select('positionId').lean();
            const assignedIds = assignments.map((a) => a.positionId);

            if (actor.isVendor) {
                filter._id = { $in: assignedIds };
            } else {
                filter.$or = [
                    ...(filter.$or ? [] : []),
                    { positionOwnerId: actor.userId },
                    { _id: { $in: assignedIds } }
                ];
                if (search) {
                    const searchOr = [
                        { title: { $regex: String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } },
                        { positionCode: { $regex: String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } },
                        { location: { $regex: String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } },
                        { clientName: { $regex: String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } }
                    ];
                    delete filter.$or;
                    filter.$and = [
                        { $or: searchOr },
                        { $or: [{ positionOwnerId: actor.userId }, { _id: { $in: assignedIds } }] }
                    ];
                }
            }
        }

        const pageNum = Math.max(1, Number(page) || 1);
        const pageSize = Math.min(100, Math.max(1, Number(limit) || 30));

        const [positions, total, statusCountsAgg] = await Promise.all([
            AtsPosition.find(filter)
                .populate('positionOwnerId', 'firstName lastName email')
                .populate('clientId', 'name companyName')
                .sort({ updatedAt: -1, createdAt: -1 })
                .skip((pageNum - 1) * pageSize)
                .limit(pageSize)
                .lean(),
            AtsPosition.countDocuments(filter),
            AtsPosition.aggregate([
                { $match: { companyId: req.companyId, isDeleted: { $ne: true } } },
                { $group: { _id: '$status', count: { $sum: 1 } } }
            ])
        ]);

        const positionIds = positions.map((p) => p._id);
        const [candCountsAgg, assignmentCountsAgg] = await Promise.all([
            AtsCandidate.aggregate([
                { $match: { companyId: req.companyId, positionId: { $in: positionIds }, isDeleted: { $ne: true } } },
                {
                    $group: {
                        _id: '$positionId',
                        total: { $sum: 1 },
                        pending: { $sum: { $cond: [{ $in: ['$reviewDecision', ['Pending', 'Info Requested', 'On Hold']] }, 1, 0] } },
                        approved: { $sum: { $cond: [{ $eq: ['$isInApprovedBucket', true] }, 1, 0] } },
                        rejected: { $sum: { $cond: [{ $eq: ['$reviewDecision', 'Rejected'] }, 1, 0] } },
                        submittedToClient: { $sum: { $cond: [{ $in: ['$atsStatus', ['Submitted to Client', 'Client Shortlisted', 'Interview Scheduled', 'Interview Completed', 'Selected', 'Offered', 'Joined']] }, 1, 0] } },
                        lastCandidateAt: { $max: '$submittedAt' }
                    }
                }
            ]),
            AtsPositionAssignment.aggregate([
                { $match: { companyId: req.companyId, positionId: { $in: positionIds }, status: 'active', isDeleted: { $ne: true } } },
                { $group: { _id: '$positionId', count: { $sum: 1 } } }
            ])
        ]);

        const statsByPos = new Map(candCountsAgg.map((s) => [String(s._id), s]));
        const assignByPos = new Map(assignmentCountsAgg.map((a) => [String(a._id), a.count]));

        const enriched = positions.map((pos) => {
            const st = statsByPos.get(String(pos._id)) || { total: 0, pending: 0, approved: 0, rejected: 0, submittedToClient: 0, lastCandidateAt: null };
            const lastActivityAt = st.lastCandidateAt && new Date(st.lastCandidateAt) > new Date(pos.updatedAt)
                ? st.lastCandidateAt
                : pos.updatedAt;
            return {
                ...pos,
                lastActivityAt,
                stats: {
                    totalResumes: st.total,
                    pendingReview: st.pending,
                    approved: st.approved,
                    rejected: st.rejected,
                    submittedToClient: st.submittedToClient,
                    assignedCount: assignByPos.get(String(pos._id)) || 0
                }
            };
        }).sort((a, b) => new Date(b.lastActivityAt) - new Date(a.lastActivityAt));

        const counts = { All: 0, Active: 0, Draft: 0, Paused: 0, Closed: 0 };
        statusCountsAgg.forEach((c) => {
            if (counts[c._id] !== undefined) counts[c._id] = c.count;
            counts.All += c.count;
        });

        return res.json({
            positions: enriched,
            total,
            page: pageNum,
            limit: pageSize,
            statusCounts: counts
        });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to fetch positions' });
    }
};

const getPosition = async (req, res) => {
    try {
        const position = await AtsPosition.findById(req.atsPosition._id)
            .populate('positionOwnerId', 'firstName lastName email')
            .populate('createdBy', 'firstName lastName email')
            .populate('clientId', 'name companyName email contactPersons')
            .lean();

        const [assignments, candStats] = await Promise.all([
            AtsPositionAssignment.find({ companyId: req.companyId, positionId: position._id, status: { $ne: 'revoked' } })
                .sort({ createdAt: -1 })
                .lean(),
            AtsCandidate.aggregate([
                { $match: { companyId: req.companyId, positionId: position._id, isDeleted: { $ne: true } } },
                {
                    $group: {
                        _id: null,
                        total: { $sum: 1 },
                        pending: { $sum: { $cond: [{ $in: ['$reviewDecision', ['Pending', 'Info Requested']] }, 1, 0] } },
                        approved: { $sum: { $cond: [{ $eq: ['$isInApprovedBucket', true] }, 1, 0] } },
                        rejected: { $sum: { $cond: [{ $eq: ['$reviewDecision', 'Rejected'] }, 1, 0] } },
                        onHold: { $sum: { $cond: [{ $eq: ['$reviewDecision', 'On Hold'] }, 1, 0] } },
                        submittedToClient: { $sum: { $cond: [{ $in: ['$atsStatus', ['Submitted to Client', 'Client Shortlisted', 'Interview Scheduled', 'Interview Completed', 'Selected', 'Offered', 'Joined']] }, 1, 0] } }
                    }
                }
            ])
        ]);

        return res.json({
            position,
            assignments,
            stats: candStats[0] || { total: 0, pending: 0, approved: 0, rejected: 0, onHold: 0, submittedToClient: 0 }
        });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to load position' });
    }
};

const updatePosition = async (req, res) => {
    try {
        const position = req.atsPosition;
        const body = req.body || {};

        const updatableStrings = ['title', 'department', 'clientName', 'experienceText', 'location', 'workMode', 'employmentType', 'jobDescription', 'educationalRequirements', 'additionalRequirements', 'aiPrompt', 'interviewQuestions', 'priority'];
        updatableStrings.forEach((field) => {
            if (body[field] !== undefined) position[field] = body[field];
        });

        if (body.clientId !== undefined) position.clientId = body.clientId || null;
        if (body.positionOwnerId) position.positionOwnerId = body.positionOwnerId;
        if (body.requiredSkills !== undefined) position.requiredSkills = parseSkillsInput(body.requiredSkills);
        if (body.niceToHaveSkills !== undefined) position.niceToHaveSkills = parseSkillsInput(body.niceToHaveSkills);
        if (body.experienceMin !== undefined) position.experienceMin = Number(body.experienceMin || 0);
        if (body.experienceMax !== undefined) {
            position.experienceMax = body.experienceMax === '' || body.experienceMax === null ? null : Number(body.experienceMax);
        }
        if (body.openPositions !== undefined) position.openPositions = Math.max(1, Number(body.openPositions || 1));
        if (body.salaryBudget !== undefined) position.salaryBudget = body.salaryBudget;
        if (body.aiScreeningSettings !== undefined) position.aiScreeningSettings = body.aiScreeningSettings;
        if (body.jdSource !== undefined) position.jdSource = body.jdSource;
        if (body.resumeNotificationSettings !== undefined) {
            position.resumeNotificationSettings = normalizeResumeNotificationSettings(body.resumeNotificationSettings);
        }

        position.updatedBy = req.atsActor.userId;

        let publishingResults = null;
        if (body.publishing || body.publishAction) {
            const applied = await applyPublishingChannels({
                position,
                channels: { ...(body.publishing || {}), action: body.publishAction },
                company: req.company
            });
            publishingResults = applied.results;
        } else if (body.status && ['Draft', 'Active', 'Paused', 'Closed'].includes(body.status)) {
            position.status = body.status;
        }

        await position.save();

        await recordAtsActivity({
            companyId: req.companyId,
            positionId: position._id,
            action: 'POSITION_UPDATED',
            description: `Updated position ${position.title} (${position.positionCode})`,
            actor: req.atsActor
        });

        const updated = await AtsPosition.findById(position._id)
            .populate('positionOwnerId', 'firstName lastName email')
            .lean();

        return res.json({ position: updated, publishingResults });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to update position' });
    }
};

const publishPosition = async (req, res) => {
    try {
        const position = req.atsPosition;
        const previousStatus = position.status;
        const { internal, resourceGateway, linkedin, action } = req.body || {};

        const { results } = await applyPublishingChannels({
            position,
            channels: { internal, resourceGateway, linkedin, action },
            company: req.company
        });

        position.updatedBy = req.atsActor.userId;
        await position.save();

        await recordAtsActivity({
            companyId: req.companyId,
            positionId: position._id,
            action: 'POSITION_PUBLISHING_UPDATED',
            description: `Publishing updated for ${position.title} (${position.positionCode}) -> status: ${position.status}`,
            actor: req.atsActor,
            metadata: { publishing: position.publishing, status: position.status }
        });

        if (position.status === 'Closed' && previousStatus !== 'Closed') {
            const assignments = await AtsPositionAssignment.find({
                companyId: req.companyId,
                positionId: position._id,
                status: 'active'
            }).lean();

            const internalUserIds = [position.positionOwnerId, ...assignments.filter((a) => a.userId).map((a) => a.userId)];
            const externalEmails = assignments
                .filter((a) => a.roleType === 'external_vendor' && a.assigneeEmail)
                .map((a) => ({ email: a.assigneeEmail, name: a.assigneeName }));

            await notifyUsers({
                io: req.app.get('io'),
                companyId: req.companyId,
                userIds: internalUserIds,
                externalEmails,
                title: `Position Closed: ${position.title}`,
                message: `Position ${position.title} (${position.positionCode}) has been closed.`,
                type: 'Info',
                link: `/recruitment/positions/${position._id}/review`,
                eventKey: 'ta_position_closed'
            });
        }

        return res.json({ position, publishingResults: results });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to update job publishing' });
    }
};

const deletePosition = async (req, res) => {
    try {
        const position = req.atsPosition;
        await position.softDelete(req.atsActor.userId);
        await recordAtsActivity({
            companyId: req.companyId,
            positionId: position._id,
            action: 'POSITION_DELETED',
            description: `Archived position ${position.title} (${position.positionCode})`,
            actor: req.atsActor
        });
        return res.json({ message: 'Position archived successfully' });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to archive position' });
    }
};

const getIntegrationSettings = async (req, res) => {
    try {
        const cfg = await AtsIntegrationConfig.findOne({ companyId: req.companyId }).lean();
        return res.json({
            linkedin: {
                connected: Boolean(cfg?.linkedin?.connected),
                organizationUrn: cfg?.linkedin?.organizationUrn || '',
                organizationName: cfg?.linkedin?.organizationName || '',
                clientId: cfg?.linkedin?.clientId || '',
                hasAccessToken: Boolean(cfg?.linkedin?.accessTokenEncrypted),
                connectedAt: cfg?.linkedin?.connectedAt || null
            },
            aiSettings: {
                enabled: cfg?.aiSettings?.enabled !== false,
                provider: cfg?.aiSettings?.provider || 'auto',
                model: cfg?.aiSettings?.model || '',
                hasCustomApiKey: Boolean(cfg?.aiSettings?.apiKeyEncrypted)
            },
            clientSubmissionTemplates: cfg?.clientSubmissionTemplates || []
        });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to load integration settings' });
    }
};

const updateIntegrationSettings = async (req, res) => {
    try {
        const { linkedin, aiSettings, clientSubmissionTemplates } = req.body || {};
        let cfg = await AtsIntegrationConfig.findOne({ companyId: req.companyId });
        if (!cfg) {
            cfg = new AtsIntegrationConfig({ companyId: req.companyId });
        }

        if (linkedin && typeof linkedin === 'object') {
            if (linkedin.disconnect) {
                cfg.linkedin.connected = false;
                cfg.linkedin.accessTokenEncrypted = '';
                cfg.linkedin.refreshTokenEncrypted = '';
            } else {
                if (linkedin.organizationUrn !== undefined) cfg.linkedin.organizationUrn = String(linkedin.organizationUrn).trim();
                if (linkedin.organizationName !== undefined) cfg.linkedin.organizationName = String(linkedin.organizationName).trim();
                if (linkedin.clientId !== undefined) cfg.linkedin.clientId = String(linkedin.clientId).trim();
                if (linkedin.clientSecret) cfg.linkedin.clientSecretEncrypted = encryptIfNeeded(linkedin.clientSecret);
                if (linkedin.accessToken) {
                    cfg.linkedin.accessTokenEncrypted = encryptIfNeeded(linkedin.accessToken);
                    cfg.linkedin.connected = true;
                    cfg.linkedin.connectedAt = new Date();
                    cfg.linkedin.connectedBy = req.atsActor.userId;
                }
                if (linkedin.connected !== undefined) cfg.linkedin.connected = Boolean(linkedin.connected);
            }
        }

        if (aiSettings && typeof aiSettings === 'object') {
            if (aiSettings.enabled !== undefined) cfg.aiSettings.enabled = Boolean(aiSettings.enabled);
            if (aiSettings.provider) cfg.aiSettings.provider = aiSettings.provider;
            if (aiSettings.model !== undefined) cfg.aiSettings.model = String(aiSettings.model).trim();
            if (aiSettings.apiKey) cfg.aiSettings.apiKeyEncrypted = encryptIfNeeded(aiSettings.apiKey);
        }

        if (Array.isArray(clientSubmissionTemplates)) {
            cfg.clientSubmissionTemplates = clientSubmissionTemplates;
        }

        await cfg.save();
        return getIntegrationSettings(req, res);
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to update integration settings' });
    }
};

const getWorkspaceLookups = async (req, res) => {
    try {
        const [users, clients] = await Promise.all([
            User.find({ companyId: req.companyId, isActive: { $ne: false } })
                .select('firstName lastName email department roles')
                .populate('roles', 'name')
                .sort({ firstName: 1 })
                .lean(),
            Client.find({ companyId: req.companyId, isDeleted: { $ne: true } })
                .select('name companyName email phone location contactPersons')
                .sort({ name: 1 })
                .lean()
        ]);

        return res.json({
            users: users.map((u) => ({
                _id: u._id,
                name: [u.firstName, u.lastName].filter(Boolean).join(' ') || u.email,
                email: u.email,
                department: u.department || '',
                roles: (u.roles || []).map((r) => r.name || r)
            })),
            clients
        });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to load workspace lookups' });
    }
};

/**
 * Reads active Talent Acquisition HiringRequests & latest recruiter Candidate submissions (read-only)
 * to display the most recent requisitions recruiters are currently working on.
 */
const getCurrentActiveRequisitions = async (req, res) => {
    try {
        const companyId = req.companyId;
        const actor = req.atsActor;

        const hrQuery = {
            status: 'Approved',
            isDeleted: { $ne: true },
            $or: [
                { companyId },
                {
                    sharedTenants: {
                        $elemMatch: {
                            companyId,
                            status: { $nin: ['Pending', 'Rejected'] }
                        }
                    }
                }
            ]
        };

        const isFullScope = ['super_admin', 'recruitment_manager'].includes(actor.atsRole);
        if (!isFullScope && !actor.isVendor && actor.userId) {
            hrQuery.$and = [
                { $or: hrQuery.$or },
                {
                    $or: [
                        { 'ownership.hiringManager': actor.userId },
                        { 'recruitmentTeam.assignedRecruiters': actor.userId },
                        { assignedUsers: actor.userId },
                        { analyticsViewers: actor.userId },
                        { createdBy: actor.userId },
                        {
                            sharedTenants: {
                                $elemMatch: {
                                    companyId,
                                    status: { $nin: ['Pending', 'Rejected'] },
                                    analyticsViewers: actor.userId
                                }
                            }
                        }
                    ]
                }
            ];
            delete hrQuery.$or;
        } else if (actor.isVendor) {
            return res.json({ requisitions: [] });
        }

        const hiringRequests = await HiringRequest.find(hrQuery)
            .populate('ownership.hiringManager', 'firstName lastName email')
            .populate('recruitmentTeam.assignedRecruiters', 'firstName lastName email')
            .populate('assignedUsers', 'firstName lastName email')
            .sort({ updatedAt: -1 })
            .lean();

        const hrIds = hiringRequests.map((h) => h._id);

        const [candAgg, linkedAtsPositions] = await Promise.all([
            LegacyCandidate.aggregate([
                { $match: { hiringRequestId: { $in: hrIds }, isDeleted: { $ne: true } } },
                { $sort: { uploadedAt: -1, createdAt: -1 } },
                {
                    $group: {
                        _id: '$hiringRequestId',
                        totalCandidates: { $sum: 1 },
                        lastCandidateAt: { $max: { $ifNull: ['$uploadedAt', '$createdAt'] } },
                        activeUploaderIds: { $addToSet: '$uploadedBy' }
                    }
                }
            ]),
            AtsPosition.find({ companyId, sourceHiringRequestId: { $in: hrIds } })
                .select('_id positionCode sourceHiringRequestId')
                .lean()
        ]);

        const uploaderIds = [...new Set(candAgg.flatMap((c) => (c.activeUploaderIds || []).map((id) => String(id))).filter(Boolean))];
        const uploaderUsers = uploaderIds.length
            ? await User.find({ _id: { $in: uploaderIds } }).select('firstName lastName email').lean()
            : [];
        const uploaderMap = new Map(uploaderUsers.map((u) => [String(u._id), u]));

        const aggByHr = new Map(candAgg.map((c) => [String(c._id), c]));
        const atsByHr = new Map(linkedAtsPositions.map((p) => [String(p.sourceHiringRequestId), p]));

        const requisitions = hiringRequests
            .filter((hr) => (aggByHr.get(String(hr._id))?.totalCandidates || 0) > 0)
            .map((hr) => {
                const agg = aggByHr.get(String(hr._id));
                const linkedAts = atsByHr.get(String(hr._id));

                const recruiterMap = new Map();
                const addRec = (u) => {
                    if (!u?._id) return;
                    recruiterMap.set(String(u._id), {
                        _id: u._id,
                        name: [u.firstName, u.lastName].filter(Boolean).join(' ') || u.email,
                        email: u.email
                    });
                };
                (hr.recruitmentTeam?.assignedRecruiters || []).forEach(addRec);
                (hr.assignedUsers || []).forEach(addRec);
                (agg?.activeUploaderIds || []).forEach((uid) => addRec(uploaderMap.get(String(uid))));

                const lastActivityAt = agg.lastCandidateAt || hr.updatedAt;

                const workLocations = Array.isArray(hr.requirements?.clientWorkLocation)
                    ? hr.requirements.clientWorkLocation.map((w) => String(w || '').trim()).filter(Boolean)
                    : [];
                const rawLoc = String(hr.requirements?.location || '').trim();
                const isModeOnly = /^(onsite|on-site|remote|hybrid|flexible|work from office|wfo|wfh)$/i.test(rawLoc);
                const resolvedLocation = workLocations.length > 0
                    ? workLocations.join(', ')
                    : (rawLoc && !isModeOnly ? rawLoc : '');

                return {
                    hiringRequestId: hr._id,
                    requestId: hr.requestId,
                    title: hr.roleDetails?.title || 'Untitled Requisition',
                    department: hr.roleDetails?.department || '',
                    employmentType: hr.roleDetails?.employmentType || 'Full-time',
                    clientName: hr.client || 'Internal',
                    location: resolvedLocation,
                    experienceMin: hr.requirements?.experienceMin ?? 0,
                    experienceMax: hr.requirements?.experienceMax ?? null,
                    openPositions: hr.hiringDetails?.openPositions || 1,
                    ownerName: hr.ownership?.hiringManager
                        ? [hr.ownership.hiringManager.firstName, hr.ownership.hiringManager.lastName].filter(Boolean).join(' ')
                        : 'Unassigned',
                    recruitersWorking: Array.from(recruiterMap.values()),
                    totalCandidates: agg.totalCandidates,
                    lastActivityAt,
                    atsPositionId: linkedAts?._id || null,
                    atsPositionCode: linkedAts?.positionCode || null
                };
            })
            .sort((a, b) => new Date(b.lastActivityAt) - new Date(a.lastActivityAt));

        return res.json({ requisitions });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to load current active requisitions' });
    }
};

const syncLegacyCandidatesIntoAts = async ({ companyId, hr, position, bucket, actorUserId }) => {
    const existingLinks = await AtsCandidate.find({
        companyId,
        positionId: position._id,
        sourceTaCandidateId: { $ne: null }
    }).select('sourceTaCandidateId').lean();

    const syncedSet = new Set(existingLinks.map((c) => String(c.sourceTaCandidateId)));
    const legacyCands = await LegacyCandidate.find({ hiringRequestId: hr._id, isDeleted: { $ne: true } })
        .populate('uploadedBy', 'firstName lastName')
        .sort({ uploadedAt: -1, createdAt: -1 })
        .lean();

    let newlySynced = 0;
    for (const lc of legacyCands) {
        if (syncedSet.has(String(lc._id))) continue;
        const seq = await SequenceCounter.getNextSequence(companyId, 'ATS_CANDIDATE');
        const candidateCode = `CND-${String(seq).padStart(4, '0')}`;
        const skills = [
            ...(lc.mustHaveSkills || []).map((s) => s.skill),
            ...(lc.niceToHaveSkills || []).map((s) => s.skill)
        ].filter(Boolean);

        const isApproved = lc.decision === 'Shortlisted' || Boolean(lc.profileShared);
        const atsCand = new AtsCandidate({
            companyId,
            positionId: position._id,
            sourceTaCandidateId: lc._id,
            candidateCode,
            candidateName: lc.candidateName || 'Candidate',
            email: (lc.email || `candidate.${seq}@placeholder.local`).toLowerCase(),
            phone: lc.mobile || '',
            normalizedMobile: normalizePhoneDigits(lc.mobile || ''),
            totalExperience: Number(lc.totalExperience || 0),
            relevantExperience: Number(lc.relevantExperience || lc.totalExperience || 0),
            currentCompany: lc.currentCompany || '',
            currentCTC: lc.currentCTC !== undefined && lc.currentCTC !== null && lc.currentCTC !== '' ? String(lc.currentCTC) : '',
            expectedCTC: lc.expectedCTC !== undefined && lc.expectedCTC !== null && lc.expectedCTC !== '' ? String(lc.expectedCTC) : '',
            primarySkills: skills,
            education: lc.qualification || '',
            currentLocation: lc.currentLocation || '',
            preferredLocation: lc.preferredLocation || '',
            noticePeriod: lc.noticePeriod !== undefined && lc.noticePeriod !== null && lc.noticePeriod !== ''
                ? String(lc.noticePeriod)
                : (lc.tatToJoin !== undefined && lc.tatToJoin !== null && lc.tatToJoin !== '' ? String(lc.tatToJoin) : ''),
            availabilityLabel: lc.noticePeriod !== undefined && lc.noticePeriod !== null && lc.noticePeriod !== ''
                ? String(lc.noticePeriod)
                : (lc.tatToJoin !== undefined && lc.tatToJoin !== null && lc.tatToJoin !== '' ? String(lc.tatToJoin) : 'TBD'),
            resumeUrl: lc.resumeUrl || '',
            resumeFileName: lc.resumeUrl ? lc.resumeUrl.split('/').pop().split('?')[0] : '',
            submittedByType: 'internal_recruiter',
            source: lc.source || '',
            submittedByUserId: lc.uploadedBy?._id || actorUserId || null,
            submittedByName: lc.uploadedBy ? [lc.uploadedBy.firstName, lc.uploadedBy.lastName].filter(Boolean).join(' ') : 'Recruiter',
            submittedAt: lc.uploadedAt || lc.createdAt || new Date(),
            atsStatus: isApproved ? 'Approved' : (lc.decision === 'Rejected' ? 'Rejected' : 'Resume Received'),
            taStatus: lc.status || '',
            reviewDecision: lc.decision === 'Shortlisted' ? 'Approved' : (lc.decision === 'Rejected' ? 'Rejected' : 'Pending'),
            isInApprovedBucket: false,
            bucketId: null
        });

        atsCand.aiScreening = computeDeterministicScreening({
            ...atsCand.toObject(),
            resumeRawText: `${atsCand.candidateName} ${skills.join(' ')} ${atsCand.currentCompany} ${atsCand.education}`
        }, position);

        await atsCand.save();
        newlySynced += 1;
    }
    return newlySynced;
};

/**
 * Safely imports (mirrors) an active HiringRequest & its candidates into the isolated ats_* collections
 * without modifying any existing HiringRequest or Candidate documents.
 */
const importHiringRequestToAts = async (req, res) => {
    try {
        const { hiringRequestId } = req.params;
        const companyId = req.companyId;

        const hr = await HiringRequest.findOne({
            _id: hiringRequestId,
            isDeleted: { $ne: true },
            $or: [
                { companyId },
                { 'sharedTenants.companyId': companyId }
            ]
        }).lean();

        if (!hr) {
            return res.status(404).json({ message: 'Requisition not found' });
        }

        const existing = await AtsPosition.findOne({ companyId, sourceHiringRequestId: hiringRequestId });
        if (existing) {
            const existingBucket = await AtsBucket.findOne({ companyId, positionId: existing._id });
            const newlySynced = await syncLegacyCandidatesIntoAts({
                companyId,
                hr,
                position: existing,
                bucket: existingBucket,
                actorUserId: req.atsActor.userId
            });
            return res.json({ position: existing, alreadyImported: true, syncedCandidates: newlySynced });
        }

        const positionCode = await generateCode(companyId, 'ATS_POSITION', 'RN');
        const workModeMap = { 'Work from Office': 'Onsite', Hybrid: 'Hybrid', Remote: 'Remote' };

        const position = new AtsPosition({
            companyId,
            positionCode,
            sourceHiringRequestId: hr._id,
            title: hr.roleDetails?.title || 'Untitled Position',
            department: hr.roleDetails?.department || '',
            clientId: hr.clientId || null,
            clientName: hr.client || '',
            requiredSkills: hr.requirements?.mustHaveSkills?.technical || [],
            niceToHaveSkills: hr.requirements?.niceToHaveSkills || [],
            experienceMin: Number(hr.requirements?.experienceMin || 0),
            experienceMax: hr.requirements?.experienceMax ?? null,
            location: hr.requirements?.location || '',
            workMode: workModeMap[hr.requirements?.workMode] || 'Onsite',
            employmentType: hr.roleDetails?.employmentType === 'Intern' ? 'Internship' : (hr.roleDetails?.employmentType || 'Full-time'),
            salaryBudget: {
                min: hr.hiringDetails?.budgetRange?.min ?? null,
                max: hr.hiringDetails?.budgetRange?.max ?? null,
                currency: hr.hiringDetails?.budgetRange?.currency || 'INR'
            },
            openPositions: Math.max(1, Number(hr.hiringDetails?.openPositions || 1)),
            jobDescription: hr.jobDescription || hr.publicJobDescription || '',
            aiPrompt: hr.aiPrompt || '',
            interviewQuestions: hr.interviewQuestions || '',
            jdSource: {
                fileUrl: hr.jobDescriptionFile || '',
                parserMode: 'manual'
            },
            positionOwnerId: hr.ownership?.hiringManager || req.atsActor.userId,
            createdBy: req.atsActor.userId,
            status: hr.status === 'Closed' ? 'Closed' : 'Active',
            priority: hr.hiringDetails?.priority || 'Medium',
            publishing: {
                internal: Boolean(hr.isPublic),
                resourceGateway: Boolean(hr.isResourceGatewayPublic)
            },
            resumeNotificationSettings: normalizeResumeNotificationSettings(hr.resumeNotificationSettings)
        });

        await position.save();

        const bucketCode = await generateCode(companyId, 'ATS_BUCKET', 'BK');
        const bucket = await AtsBucket.create({
            companyId,
            positionId: position._id,
            bucketCode,
            title: `${position.title} – Shortlisted`,
            createdBy: req.atsActor.userId
        });
        position.bucketId = bucket._id;
        position.bucketCode = bucketCode;
        await position.save();

        // Mirror assigned recruiters into AtsPositionAssignment
        const recruiterIds = [...new Set([
            ...(hr.recruitmentTeam?.assignedRecruiters || []),
            ...(hr.assignedUsers || [])
        ].map((id) => String(id)).filter(Boolean))];

        if (recruiterIds.length) {
            const recUsers = await User.find({ _id: { $in: recruiterIds } }).select('firstName lastName email employeeCode').lean();
            for (const u of recUsers) {
                await AtsPositionAssignment.create({
                    companyId,
                    positionId: position._id,
                    assigneeKind: 'user',
                    roleType: 'internal_recruiter',
                    userId: u._id,
                    assigneeCode: u.employeeCode || '',
                    assigneeName: [u.firstName, u.lastName].filter(Boolean).join(' ') || u.email,
                    assigneeEmail: u.email,
                    accessType: 'permanent',
                    status: 'active',
                    assignedBy: req.atsActor.userId
                });
            }
        }

        const syncedCandidates = await syncLegacyCandidatesIntoAts({
            companyId,
            hr,
            position,
            bucket,
            actorUserId: req.atsActor.userId
        });

        await recordAtsActivity({
            companyId,
            positionId: position._id,
            action: 'REQUISITION_IMPORTED_TO_ATS',
            description: `Opened ${hr.requestId} (${position.title}) in Smart Recruitment ATS (${syncedCandidates} candidate(s) synced)`,
            actor: req.atsActor,
            metadata: { hiringRequestId: hr._id, requestId: hr.requestId, syncedCandidates }
        });

        return res.status(201).json({ position, alreadyImported: false, syncedCandidates });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to open requisition in Smart ATS' });
    }
};

module.exports = {
    parseJdFile,
    createPosition,
    listPositions,
    getPosition,
    updatePosition,
    publishPosition,
    deletePosition,
    getIntegrationSettings,
    updateIntegrationSettings,
    getWorkspaceLookups,
    getCurrentActiveRequisitions,
    importHiringRequestToAts,
    syncLegacyCandidatesIntoAts
};
