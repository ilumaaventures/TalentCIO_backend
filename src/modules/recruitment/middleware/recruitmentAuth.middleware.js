const jwt = require('jsonwebtoken');
const User = require('../../user/user.model');
const Company = require('../../company/company.model');
const { resolveRolesWithInheritance } = require('../../../utils/permissionResolver');
const { getTokenFromRequest } = require('../../../common/utils/sessionCookies');
const AtsVendorAccess = require('../models/atsVendorAccess.model');
const AtsPosition = require('../models/atsPosition.model');
const AtsPositionAssignment = require('../models/atsPositionAssignment.model');

const ADMIN_ROLE_NAMES = new Set(['Admin', 'Super Admin', 'System Admin']);

const getRecruitmentToken = (req) => {
    const authHeader = req.headers.authorization || '';
    if (authHeader.startsWith('Bearer ')) {
        return authHeader.split(' ')[1];
    }
    if (req.headers['x-ats-vendor-token']) {
        return String(req.headers['x-ats-vendor-token']).trim();
    }
    const cookieHeader = String(req.headers.cookie || '');
    const match = cookieHeader.match(/(?:^|;\s*)ats_vendor_session=([^;]+)/);
    if (match?.[1]) {
        try {
            return decodeURIComponent(match[1]);
        } catch {
            return match[1];
        }
    }
    return getTokenFromRequest(req);
};

const resolveAtsRole = (userDoc) => {
    const roleNames = (userDoc.roles || []).map((r) => String(r?.name || r || '').trim());
    const permKeys = new Set(userDoc.permissions || []);

    if (
        roleNames.some((n) => ADMIN_ROLE_NAMES.has(n)) ||
        permKeys.has('*') ||
        permKeys.has('recruitment.super_admin')
    ) {
        return 'super_admin';
    }

    if (
        roleNames.some((n) => /recruitment\s*manager|talent\s*acquisition\s*manager|hr\s*manager|hr\s*head/i.test(n)) ||
        permKeys.has('ta.manage') ||
        permKeys.has('ta.hiring_request.manage') ||
        permKeys.has('recruitment.manager')
    ) {
        return 'recruitment_manager';
    }

    if (
        permKeys.has('recruitment.position_owner') ||
        permKeys.has('ta.requisition.manage.assigned') ||
        permKeys.has('ta.candidate.make_decision')
    ) {
        return 'position_owner';
    }

    return 'internal_recruiter';
};

/**
 * Unified recruitment auth middleware:
 * - Supports existing TalentCIO User JWTs (read-only lookup, zero edits to core auth)
 * - Supports dedicated AtsVendorAccess JWTs (internal_recruiter / external_vendor temp or perm)
 */
const protectRecruitment = async (req, res, next) => {
    const token = getRecruitmentToken(req);
    if (!token) {
        return res.status(401).json({ message: 'Not authorized, recruitment token missing' });
    }

    try {
        const decoded = jwt.verify(token, process.env.JWT_SECRET);

        // 1. Dedicated External Vendor / Temporary Recruiter JWT
        if (decoded?.type === 'ats_vendor') {
            const vendor = await AtsVendorAccess.findById(decoded.id).lean();
            if (!vendor || vendor.isDeleted) {
                return res.status(401).json({ message: 'Vendor access account not found', code: 'VENDOR_NOT_FOUND' });
            }

            if (vendor.status === 'deactivated') {
                return res.status(403).json({ message: 'Your recruitment access has been deactivated', code: 'VENDOR_DEACTIVATED' });
            }

            if (
                vendor.status === 'expired' ||
                (vendor.accessType === 'temporary' && vendor.expiresAt && new Date(vendor.expiresAt).getTime() <= Date.now())
            ) {
                if (vendor.status !== 'expired') {
                    await AtsVendorAccess.updateOne({ _id: vendor._id }, { $set: { status: 'expired' } });
                }
                return res.status(401).json({ message: 'Your temporary recruitment access has expired', code: 'VENDOR_ACCESS_EXPIRED' });
            }

            if (Number(vendor.tokenVersion || 0) !== Number(decoded.tokenVersion || 0)) {
                return res.status(401).json({ message: 'Session expired. Please sign in again.', code: 'TOKEN_VERSION_MISMATCH' });
            }

            if (req.companyId && String(vendor.companyId) !== String(req.companyId)) {
                return res.status(403).json({ message: 'Workspace mismatch for vendor account', code: 'TENANT_MISMATCH' });
            }

            const companyId = req.companyId || vendor.companyId;
            if (!req.company) {
                req.company = await Company.findById(companyId).select('name subdomain settings enabledModules status').lean();
            }
            req.companyId = companyId;

            req.atsActor = {
                actorType: 'vendor',
                isVendor: true,
                isInternalUser: false,
                atsRole: vendor.roleType === 'internal_recruiter' ? 'internal_recruiter' : 'external_vendor',
                roleType: vendor.roleType,
                vendorAccessId: vendor._id,
                userId: vendor.linkedUserId || null,
                name: vendor.name,
                email: vendor.email,
                code: vendor.accessCode,
                organizationName: vendor.organizationName || '',
                accessType: vendor.accessType,
                expiresAt: vendor.expiresAt,
                permissions: vendor.permissions || {}
            };
            return next();
        }

        // 2. Standard TalentCIO Employee / Manager / Admin JWT (read-only)
        const userDoc = await User.findById(decoded.id)
            .select('firstName lastName email roles companyId tokenVersion isActive department')
            .lean();

        if (!userDoc || userDoc.isActive === false) {
            return res.status(401).json({ message: 'Not authorized, user account inactive or missing' });
        }

        if (Number(userDoc.tokenVersion || 0) !== Number(decoded.tokenVersion || 0)) {
            return res.status(401).json({ message: 'Session expired. Please login again.' });
        }

        if (req.companyId && userDoc.companyId && String(userDoc.companyId) !== String(req.companyId)) {
            return res.status(403).json({ message: 'Tenant mismatch', code: 'TENANT_MISMATCH' });
        }

        const companyId = req.companyId || userDoc.companyId;
        if (!req.company && companyId) {
            req.company = await Company.findById(companyId).select('name subdomain settings enabledModules status').lean();
        }
        req.companyId = companyId;

        const resolvedRoleContext = await resolveRolesWithInheritance({
            roleIds: Array.isArray(userDoc.roles) ? userDoc.roles : [],
            companyId
        });

        userDoc.roles = resolvedRoleContext.roles || [];
        userDoc.permissions = resolvedRoleContext.permissionKeys || [];
        req.user = userDoc;

        const fullName = [userDoc.firstName, userDoc.lastName].filter(Boolean).join(' ') || userDoc.email;
        const atsRole = resolveAtsRole(userDoc);
        const hasRecruitmentPageAccess = atsRole === 'super_admin'
            || (userDoc.permissions || []).includes('recruitment.view');

        if (!hasRecruitmentPageAccess) {
            return res.status(403).json({
                message: 'You do not have permission to access the Recruitment page',
                code: 'RECRUITMENT_ACCESS_DENIED'
            });
        }

        req.atsActor = {
            actorType: 'user',
            isVendor: false,
            isInternalUser: true,
            atsRole,
            roleType: atsRole,
            userId: userDoc._id,
            vendorAccessId: null,
            name: fullName,
            email: userDoc.email,
            code: '',
            organizationName: req.company?.name || '',
            permissions: {
                canViewAssignedPositions: true,
                canUploadResumes: true,
                canViewSubmissionStatus: true,
                canViewAiScore: true
            }
        };

        return next();
    } catch (error) {
        return res.status(401).json({ message: 'Not authorized, invalid recruitment token' });
    }
};

const requireAtsRoles = (...allowedRoles) => (req, res, next) => {
    const actor = req.atsActor;
    if (!actor) {
        return res.status(401).json({ message: 'Unauthorized' });
    }
    if (actor.atsRole === 'super_admin' || allowedRoles.includes(actor.atsRole)) {
        return next();
    }
    return res.status(403).json({ message: 'Insufficient recruitment permissions for this action' });
};

/**
 * Verifies whether req.atsActor can access a given position and attaches req.atsPosition + req.atsAssignment.
 * Super Admins & Recruitment Managers have full access; Position Owners can access owned positions;
 * Internal Recruiters & External Vendors can ONLY access actively assigned, unexpired positions.
 */
const loadAccessiblePosition = ({ requireOwnerOrManager = false } = {}) => async (req, res, next) => {
    try {
        const positionId = req.params.positionId || req.params.id;
        const position = await AtsPosition.findOne({
            _id: positionId,
            companyId: req.companyId
        });

        if (!position) {
            return res.status(404).json({ message: 'Job position not found' });
        }

        const actor = req.atsActor;
        const isManagerOrAdmin = ['super_admin', 'recruitment_manager'].includes(actor.atsRole);
        const isOwner = Boolean(actor.userId && String(position.positionOwnerId) === String(actor.userId));

        if (requireOwnerOrManager && !isManagerOrAdmin && !isOwner) {
            return res.status(403).json({ message: 'Only the Position Owner, Recruitment Manager, or Super Admin can perform this action' });
        }

        if (isManagerOrAdmin || isOwner) {
            req.atsPosition = position;
            req.isPositionOwner = isOwner;
            req.isManagerOrAdmin = isManagerOrAdmin;
            return next();
        }

        // Check active, non-expired assignment for internal recruiter or external vendor
        const assignmentQuery = {
            companyId: req.companyId,
            positionId: position._id,
            status: 'active'
        };
        if (actor.isVendor) {
            assignmentQuery.vendorAccessId = actor.vendorAccessId;
        } else {
            assignmentQuery.userId = actor.userId;
        }

        const assignment = await AtsPositionAssignment.findOne(assignmentQuery);
        if (!assignment) {
            return res.status(403).json({ message: 'You are not assigned to this position' });
        }

        if (assignment.accessType === 'temporary' && assignment.expiresAt && new Date(assignment.expiresAt).getTime() <= Date.now()) {
            assignment.status = 'expired';
            await assignment.save();
            return res.status(403).json({ message: 'Your temporary assignment to this position has expired' });
        }

        req.atsPosition = position;
        req.atsAssignment = assignment;
        req.isPositionOwner = false;
        req.isManagerOrAdmin = false;
        return next();
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to verify position access' });
    }
};

module.exports = {
    protectRecruitment,
    requireAtsRoles,
    loadAccessiblePosition
};
