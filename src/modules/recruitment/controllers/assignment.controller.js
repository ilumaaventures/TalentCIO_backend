const crypto = require('crypto');
const bcrypt = require('bcrypt');
const SequenceCounter = require('../../workflow/sequenceCounter.model');
const User = require('../../user/user.model');
const AtsVendorAccess = require('../models/atsVendorAccess.model');
const AtsPosition = require('../models/atsPosition.model');
const AtsPositionAssignment = require('../models/atsPositionAssignment.model');
const AtsCandidate = require('../models/atsCandidate.model');
const { notifyUsers } = require('../services/recruitmentNotification.service');
const { recordAtsActivity } = require('../utils/atsAudit');

const generateTempPassword = () => `TC-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

const createVendorOrRecruiterAccess = async (req, res) => {
    try {
        const {
            roleType = 'external_vendor',
            name,
            organizationName = '',
            email,
            phone = '',
            password = '',
            accessType = 'temporary',
            expiresAt = null,
            durationDays = null,
            permissions = {},
            linkedUserId = null,
            sendCredentialsEmail = true
        } = req.body || {};

        if (!name || !email) {
            return res.status(400).json({ message: 'Name and Email are required' });
        }

        const normalizedEmail = String(email).trim().toLowerCase();
        const existing = await AtsVendorAccess.findOne({ companyId: req.companyId, email: normalizedEmail });
        if (existing) {
            return res.status(409).json({ message: 'A recruiter/vendor access profile already exists with this email' });
        }

        const prefix = roleType === 'internal_recruiter' ? 'REC' : 'VND';
        const seq = await SequenceCounter.getNextSequence(req.companyId, `ATS_${prefix}`);
        const accessCode = `${prefix}-${String(seq).padStart(4, '0')}`;

        let computedExpiry = null;
        if (accessType === 'temporary') {
            if (expiresAt) {
                computedExpiry = new Date(expiresAt);
            } else {
                const days = Math.max(1, Number(durationDays || 30));
                computedExpiry = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
            }
        }

        const trimmedPassword = String(password || '').trim();
        if (trimmedPassword && trimmedPassword.length < 6) {
            return res.status(400).json({ message: 'Password must be at least 6 characters' });
        }
        const tempPassword = trimmedPassword || generateTempPassword();
        const passwordHash = await bcrypt.hash(tempPassword, 10);

        const vendor = await AtsVendorAccess.create({
            companyId: req.companyId,
            accessCode,
            roleType,
            linkedUserId: linkedUserId || null,
            name: String(name).trim(),
            organizationName: String(organizationName || '').trim(),
            email: normalizedEmail,
            phone: String(phone || '').trim(),
            passwordHash,
            accessType,
            expiresAt: computedExpiry,
            status: 'active',
            permissions: {
                canViewAssignedPositions: permissions.canViewAssignedPositions !== false,
                canUploadResumes: permissions.canUploadResumes !== false,
                canViewSubmissionStatus: permissions.canViewSubmissionStatus !== false,
                canViewAiScore: Boolean(permissions.canViewAiScore)
            },
            mustResetPassword: !trimmedPassword,
            createdBy: req.atsActor.userId
        });

        if (sendCredentialsEmail) {
            await notifyUsers({
                io: req.app.get('io'),
                companyId: req.companyId,
                origin: req.headers?.origin || '',
                externalEmails: [{
                    email: vendor.email,
                    name: vendor.name,
                    link: '/recruitment/vendor-login',
                    actionLabel: 'Login to Recruitment Portal'
                }],
                title: `Your TalentCIO Recruitment Access (${accessCode})`,
                message: `You have been granted ${accessType} recruitment access.`,
                emailLines: [
                    `Login Email: ${vendor.email}`,
                    `${trimmedPassword ? 'Password' : 'Temporary Password'}: ${tempPassword}`
                ]
            });
        }

        await recordAtsActivity({
            companyId: req.companyId,
            action: 'VENDOR_ACCESS_CREATED',
            description: `Created ${accessType} ${roleType} access ${accessCode} for ${vendor.name}`,
            actor: req.atsActor,
            metadata: { accessCode, roleType, accessType, expiresAt: computedExpiry }
        });

        const safeVendor = vendor.toObject();
        delete safeVendor.passwordHash;

        return res.status(201).json({
            vendorAccess: safeVendor,
            generatedCredentials: {
                accessCode,
                email: vendor.email,
                tempPassword
            }
        });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to create recruiter/vendor access' });
    }
};

const listVendorAccesses = async (req, res) => {
    try {
        const accesses = await AtsVendorAccess.find({ companyId: req.companyId })
            .sort({ createdAt: -1 })
            .lean();

        const accessIds = accesses.map((a) => a._id);
        const [assignmentsAgg, candidatesAgg] = await Promise.all([
            AtsPositionAssignment.aggregate([
                { $match: { companyId: req.companyId, vendorAccessId: { $in: accessIds }, status: 'active', isDeleted: { $ne: true } } },
                { $group: { _id: '$vendorAccessId', activePositions: { $sum: 1 } } }
            ]),
            AtsCandidate.aggregate([
                { $match: { companyId: req.companyId, submittedByVendorId: { $in: accessIds }, isDeleted: { $ne: true } } },
                {
                    $group: {
                        _id: '$submittedByVendorId',
                        totalSubmitted: { $sum: 1 },
                        approved: { $sum: { $cond: [{ $eq: ['$isInApprovedBucket', true] }, 1, 0] } }
                    }
                }
            ])
        ]);

        const posMap = new Map(assignmentsAgg.map((r) => [String(r._id), r.activePositions]));
        const candMap = new Map(candidatesAgg.map((r) => [String(r._id), r]));

        const enriched = accesses.map((a) => ({
            ...a,
            activePositions: posMap.get(String(a._id)) || 0,
            totalSubmitted: candMap.get(String(a._id))?.totalSubmitted || 0,
            approvedCount: candMap.get(String(a._id))?.approved || 0
        }));

        return res.json({ vendorAccesses: enriched });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to list recruiter/vendor access accounts' });
    }
};

const updateVendorAccess = async (req, res) => {
    try {
        const vendor = await AtsVendorAccess.findOne({ _id: req.params.id, companyId: req.companyId });
        if (!vendor) {
            return res.status(404).json({ message: 'Recruiter/Vendor access record not found' });
        }

        const { status, accessType, expiresAt, durationDays, permissions, organizationName, phone, name } = req.body || {};
        if (name) vendor.name = String(name).trim();
        if (organizationName !== undefined) vendor.organizationName = String(organizationName).trim();
        if (phone !== undefined) vendor.phone = String(phone).trim();
        if (accessType && ['temporary', 'permanent'].includes(accessType)) {
            vendor.accessType = accessType;
            if (accessType === 'permanent') {
                vendor.expiresAt = null;
            }
        }
        if (vendor.accessType === 'temporary') {
            if (expiresAt) vendor.expiresAt = new Date(expiresAt);
            else if (durationDays) vendor.expiresAt = new Date(Date.now() + Number(durationDays) * 24 * 60 * 60 * 1000);
        }
        if (permissions && typeof permissions === 'object') {
            vendor.permissions = { ...vendor.permissions.toObject(), ...permissions };
        }
        if (status && ['active', 'expired', 'deactivated'].includes(status)) {
            vendor.status = status;
            if (status === 'deactivated') {
                vendor.deactivatedBy = req.atsActor.userId;
                vendor.deactivatedAt = new Date();
                vendor.tokenVersion = (vendor.tokenVersion || 0) + 1;
            }
        }

        await vendor.save();

        // Sync assignment status if vendor deactivated or reactivated
        if (status === 'deactivated') {
            await AtsPositionAssignment.updateMany(
                { companyId: req.companyId, vendorAccessId: vendor._id, status: 'active' },
                { $set: { status: 'revoked', revokedBy: req.atsActor.userId, revokedAt: new Date() } }
            );
        }

        await recordAtsActivity({
            companyId: req.companyId,
            action: 'VENDOR_ACCESS_UPDATED',
            description: `Updated access for ${vendor.name} (${vendor.accessCode}) -> status: ${vendor.status}`,
            actor: req.atsActor
        });

        return res.json({ vendorAccess: vendor });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to update access' });
    }
};

const regenerateVendorCredentials = async (req, res) => {
    try {
        const vendor = await AtsVendorAccess.findOne({ _id: req.params.id, companyId: req.companyId }).select('+passwordHash');
        if (!vendor) {
            return res.status(404).json({ message: 'Recruiter/Vendor account not found' });
        }

        const tempPassword = generateTempPassword();
        vendor.passwordHash = await bcrypt.hash(tempPassword, 10);
        vendor.mustResetPassword = true;
        vendor.tokenVersion = (vendor.tokenVersion || 0) + 1;
        if (vendor.status === 'expired' && vendor.accessType === 'permanent') {
            vendor.status = 'active';
        }
        await vendor.save();

        await notifyUsers({
            io: req.app.get('io'),
            companyId: req.companyId,
            externalEmails: [{
                email: vendor.email,
                name: vendor.name,
                link: '/recruitment/vendor-login',
                actionLabel: 'Login with New Password'
            }],
            title: `Updated TalentCIO Recruitment Credentials (${vendor.accessCode})`,
            message: 'New temporary login credentials have been generated for your account.',
            emailLines: [
                `Login Email: ${vendor.email}`,
                `New Temporary Password: ${tempPassword}`
            ]
        });

        return res.json({
            generatedCredentials: {
                accessCode: vendor.accessCode,
                email: vendor.email,
                tempPassword
            }
        });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to regenerate credentials' });
    }
};

const assignToPosition = async (req, res) => {
    try {
        const position = req.atsPosition;
        const {
            assigneeKind, // 'user' | 'vendor_access'
            userId,
            vendorAccessId,
            roleType = 'internal_recruiter',
            accessType = 'permanent',
            expiresAt = null,
            durationDays = null,
            permissions = {}
        } = req.body || {};

        let assigneeName = '';
        let assigneeEmail = '';
        let assigneeCode = '';
        let resolvedRoleType = roleType;
        let resolvedAccessType = accessType;
        let resolvedExpiry = expiresAt ? new Date(expiresAt) : (durationDays ? new Date(Date.now() + Number(durationDays) * 24 * 60 * 60 * 1000) : null);

        if (assigneeKind === 'vendor_access') {
            if (!vendorAccessId) return res.status(400).json({ message: 'vendorAccessId is required' });
            const vendor = await AtsVendorAccess.findOne({ _id: vendorAccessId, companyId: req.companyId }).lean();
            if (!vendor || vendor.status !== 'active') {
                return res.status(400).json({ message: 'Selected vendor/recruiter access account is not active' });
            }
            assigneeName = vendor.name;
            assigneeEmail = vendor.email;
            assigneeCode = vendor.accessCode;
            resolvedRoleType = vendor.roleType;
            if (!resolvedExpiry && vendor.accessType === 'temporary') {
                resolvedAccessType = 'temporary';
                resolvedExpiry = vendor.expiresAt;
            }
        } else {
            if (!userId) return res.status(400).json({ message: 'userId is required' });
            const user = await User.findOne({ _id: userId, companyId: req.companyId, isActive: { $ne: false } })
                .select('firstName lastName email employeeCode')
                .lean();
            if (!user) return res.status(404).json({ message: 'Internal user not found' });
            assigneeName = [user.firstName, user.lastName].filter(Boolean).join(' ') || user.email;
            assigneeEmail = user.email;
            assigneeCode = user.employeeCode || '';
            resolvedRoleType = 'internal_recruiter';
        }

        const existingQuery = {
            companyId: req.companyId,
            positionId: position._id,
            status: 'active',
            ...(assigneeKind === 'vendor_access' ? { vendorAccessId } : { userId })
        };

        let assignment = await AtsPositionAssignment.findOne(existingQuery);
        if (assignment) {
            assignment.accessType = resolvedAccessType;
            assignment.expiresAt = resolvedAccessType === 'temporary' ? resolvedExpiry : null;
            assignment.permissions = { ...assignment.permissions.toObject(), ...permissions };
            await assignment.save();
        } else {
            assignment = await AtsPositionAssignment.create({
                companyId: req.companyId,
                positionId: position._id,
                assigneeKind: assigneeKind === 'vendor_access' ? 'vendor_access' : 'user',
                roleType: resolvedRoleType,
                userId: assigneeKind === 'vendor_access' ? null : userId,
                vendorAccessId: assigneeKind === 'vendor_access' ? vendorAccessId : null,
                assigneeCode,
                assigneeName,
                assigneeEmail,
                accessType: resolvedAccessType,
                expiresAt: resolvedAccessType === 'temporary' ? resolvedExpiry : null,
                status: 'active',
                permissions: {
                    canUploadResumes: permissions.canUploadResumes !== false,
                    canViewOwnSubmissions: permissions.canViewOwnSubmissions !== false,
                    canViewSubmissionStatus: permissions.canViewSubmissionStatus !== false
                },
                assignedBy: req.atsActor.userId
            });
        }

        // Notify assigned user or vendor
        await notifyUsers({
            io: req.app.get('io'),
            companyId: req.companyId,
            userIds: assigneeKind === 'vendor_access' ? [] : [userId],
            externalEmails: assigneeKind === 'vendor_access'
                ? [{ email: assigneeEmail, name: assigneeName, link: '/recruitment/vendor-login', actionLabel: 'View Assigned Position' }]
                : [],
            title: `Position Assigned: ${position.title} (${position.positionCode})`,
            message: `You have been assigned to ${position.title} (${position.positionCode}) to source and submit candidates.`,
            type: 'Action',
            link: assigneeKind === 'vendor_access' ? '/recruitment/vendor-portal' : `/recruitment/positions/${position._id}/review`,
            eventKey: 'ta_position_assigned'
        });

        await recordAtsActivity({
            companyId: req.companyId,
            positionId: position._id,
            assignmentId: assignment._id,
            action: 'ASSIGNEE_ADDED',
            description: `Assigned ${assigneeName} (${resolvedRoleType}) to ${position.title}`,
            actor: req.atsActor
        });

        return res.status(201).json({ assignment });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to assign recruiter/vendor' });
    }
};

const listPositionAssignments = async (req, res) => {
    try {
        const assignments = await AtsPositionAssignment.find({
            companyId: req.companyId,
            positionId: req.atsPosition._id,
            status: { $ne: 'revoked' }
        })
            .sort({ createdAt: -1 })
            .lean();

        return res.json({ assignments });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to list assignments' });
    }
};

const removePositionAssignment = async (req, res) => {
    try {
        const assignment = await AtsPositionAssignment.findOne({
            _id: req.params.assignmentId,
            companyId: req.companyId,
            positionId: req.atsPosition._id
        });
        if (!assignment) {
            return res.status(404).json({ message: 'Assignment not found' });
        }

        assignment.status = 'revoked';
        assignment.revokedBy = req.atsActor.userId;
        assignment.revokedAt = new Date();
        await assignment.save();

        await recordAtsActivity({
            companyId: req.companyId,
            positionId: req.atsPosition._id,
            assignmentId: assignment._id,
            action: 'ASSIGNEE_REMOVED',
            description: `Removed ${assignment.assigneeName} from ${req.atsPosition.title}`,
            actor: req.atsActor
        });

        return res.json({ message: 'Assignment removed successfully' });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to remove assignment' });
    }
};

module.exports = {
    createVendorOrRecruiterAccess,
    listVendorAccesses,
    updateVendorAccess,
    regenerateVendorCredentials,
    assignToPosition,
    listPositionAssignments,
    removePositionAssignment
};
