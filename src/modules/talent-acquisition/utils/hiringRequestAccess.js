const ADMIN_ROLE_NAMES = new Set([
    'Admin', 'HR', 'Super Admin', 'System Admin', 'Manager', 'Recruiter', 'HR Manager', 'HR Admin',
    'admin', 'hr', 'super admin', 'system admin', 'manager', 'recruiter', 'hr manager', 'hr admin'
]);
const { buildTABacHiringRequestConstraint, matchesTABacHiringRequest } = require('./taABAC');

const normalizeClientName = (value) => String(value || '').trim().toLowerCase();

const getAssignedClientNames = (user) => (
    [...new Set(
        (Array.isArray(user?.taAssignedClients) ? user.taAssignedClients : [])
            .map((client) => String(client || '').trim())
            .filter(Boolean)
    )]
);

const hasAssignedClientAccess = (hiringRequest, user) => {
    const assignedClientNames = getAssignedClientNames(user).map(normalizeClientName);
    if (!assignedClientNames.length) {
        return false;
    }

    return assignedClientNames.includes(normalizeClientName(hiringRequest?.client));
};

const getRoleName = (role) => {
    if (!role) return '';
    if (typeof role === 'string') return role;
    return role.name || '';
};

const getUserPermissionKeys = (user) => {
    const directPermissions = Array.isArray(user?.permissions) ? user.permissions : [];
    const rolePermissions = Array.isArray(user?.roles)
        ? user.roles.flatMap((role) => (
            Array.isArray(role?.permissions)
                ? role.permissions.map((permission) => permission?.key).filter(Boolean)
                : []
        ))
        : [];

    return [...new Set([...directPermissions, ...rolePermissions])];
};

const isHiringRequestAdmin = (user) => {
    if (!user) return false;
    if (user.isAdmin || user.isSystemAdmin || user.isSuperAdmin || user.hasAllPermissions) {
        return true;
    }

    const permissions = getUserPermissionKeys(user);
    if (permissions.includes('*') || permissions.includes('admin') || permissions.includes('ta.requisition.manage.all')) {
        return true;
    }

    const singleRole = getRoleName(user.role);
    if (singleRole && (ADMIN_ROLE_NAMES.has(singleRole) || ADMIN_ROLE_NAMES.has(singleRole.toLowerCase()))) {
        return true;
    }

    const roleNames = Array.isArray(user?.roles) ? user.roles.map(getRoleName).filter(Boolean) : [];
    return roleNames.some((roleName) => ADMIN_ROLE_NAMES.has(roleName) || ADMIN_ROLE_NAMES.has(roleName.toLowerCase()));
};

const REQUISITION_GLOBAL_PERMISSION_MAP = {
    view: ['ta.requisition.manage.all', 'ta.view', 'ta.analytics.global', 'ta.candidate.view', 'ta.hiring_request.manage', 'ta.create', 'ta.edit', 'ta.super_approve'],
    create: ['ta.requisition.manage.all', 'ta.requisition.create', 'ta.create', 'ta.view'],
    edit: ['ta.requisition.manage.all', 'ta.requisition.update', 'ta.edit'],
    delete: ['ta.requisition.manage.all', 'ta.requisition.delete', 'ta.delete'],
    manage: ['ta.hiring_request.manage', 'ta.manage', 'ta.super_approve']
};

const REQUISITION_ASSIGNED_PERMISSION_MAP = {
    view: ['ta.requisition.manage.assigned', 'ta.requisition.read', 'ta.analytics.assigned', 'ta.candidate.manage.assigned', 'ta.view', 'ta.candidate.view'],
    edit: ['ta.requisition.manage.assigned', 'ta.edit'],
    delete: ['ta.requisition.manage.assigned', 'ta.delete']
};

const normalizeRequisitionAction = (action = 'view') => {
    if (action === 'config_manage') return 'manage';
    return action || 'view';
};

const hasGlobalRequisitionPermission = (user, action = 'view') => {
    if (isHiringRequestAdmin(user)) return true;
    const permissions = getUserPermissionKeys(user);
    if (permissions.includes('*')) {
        return true;
    }

    const allowedPermissions = REQUISITION_GLOBAL_PERMISSION_MAP[normalizeRequisitionAction(action)] || [];
    return allowedPermissions.some((permission) => permissions.includes(permission));
};

const hasAssignedRequisitionPermission = (user, action = 'view') => {
    if (isHiringRequestAdmin(user)) return true;
    const permissions = getUserPermissionKeys(user);
    const allowedPermissions = REQUISITION_ASSIGNED_PERMISSION_MAP[normalizeRequisitionAction(action)] || [];
    return allowedPermissions.some((permission) => permissions.includes(permission));
};

const buildAccessibleHiringRequestQuery = async (companyId, user, options = {}) => {
    const acceptedShareElemMatch = {
        companyId,
        status: { $nin: ['Pending', 'Rejected'] }
    };
    const query = {
        $or: [
            { companyId },
            { sharedTenants: { $elemMatch: acceptedShareElemMatch } }
        ]
    };
    const action = normalizeRequisitionAction(options.action || 'view');

    if (isHiringRequestAdmin(user) || hasGlobalRequisitionPermission(user, action)) {
        const adminAbacConstraint = await buildTABacHiringRequestConstraint({
            companyId,
            user,
            action
        });

        if (!adminAbacConstraint) {
            return query;
        }

        return {
            $and: [
                query,
                adminAbacConstraint
            ]
        };
    }

    if (!hasAssignedRequisitionPermission(user, action) && !(action === 'view' && user?._id)) {
        return {
            $and: [
                query,
                { _id: { $in: [] } }
            ]
        };
    }

    const baseAccessQuery = {
        $or: [
            { sharedTenants: { $elemMatch: acceptedShareElemMatch } },
            { companyId }
        ]
    };
    const userRoleOrs = [];
    if (action === 'view') {
        const mongoose = require('mongoose');
        const Candidate = mongoose.model('Candidate');
        const interviewerRequestIds = await Candidate.find({
            companyId,
            $or: [
                { 'interviewRounds.assignedTo': user._id },
                { 'interviewRounds.evaluatedBy': user._id }
            ],
            isDeleted: { $ne: true }
        }).distinct('hiringRequestId');

        userRoleOrs.push(
            { createdBy: user?._id },
            { 'ownership.hiringManager': user?._id },
            { assignedUsers: user?._id },
            { analyticsViewers: user?._id },
            { 'ownership.interviewPanel': user?._id },
            { _id: { $in: interviewerRequestIds } }
        );
    } else {
        userRoleOrs.push(
            { createdBy: user?._id },
            { 'ownership.hiringManager': user?._id },
            { assignedUsers: user?._id }
        );
    }
    const assignedClientNames = getAssignedClientNames(user);
    if (assignedClientNames.length > 0) {
        userRoleOrs.push({ companyId, client: { $in: assignedClientNames } });
    }

    const sharedAccessOrs = [
        { assignedUsers: user?._id }
    ];
    if (action === 'view') {
        sharedAccessOrs.push(
            { analyticsViewers: user?._id },
            { interviewPanel: user?._id }
        );
    }
    if (assignedClientNames.length > 0) {
        sharedAccessOrs.push({ assignedClient: { $in: assignedClientNames } });
    }

    userRoleOrs.push({
        sharedTenants: {
            $elemMatch: {
                companyId,
                status: { $nin: ['Pending', 'Rejected'] },
                $or: sharedAccessOrs
            }
        }
    });

    const abacConstraint = await buildTABacHiringRequestConstraint({
        companyId,
        user,
        action
    });

    const combinedQuery = {
        $and: [
            baseAccessQuery,
            { $or: userRoleOrs }
        ]
    };

    if (!abacConstraint) {
        return combinedQuery;
    }

    return {
        $and: [
            combinedQuery,
            abacConstraint
        ]
    };
};

const canAccessHiringRequest = async (hiringRequest, companyId, user, options = {}) => {
    if (!hiringRequest || !user?._id) {
        return false;
    }

    const action = normalizeRequisitionAction(options.action || 'view');

    // Check if requisition is shared with this tenant (and accepted / legacy)
    const shareEntry = Array.isArray(hiringRequest.sharedTenants)
        ? hiringRequest.sharedTenants.find(
            st => String(st.companyId?._id || st.companyId) === String(companyId) && !['Pending', 'Rejected'].includes(st.status)
        )
        : null;
    const isSharedWithTenant = Boolean(shareEntry);

    if (isSharedWithTenant) {
        if (action !== 'view' && shareEntry.accessLevel === 'view_only') {
            return false;
        }

        const effectiveClient = shareEntry.assignedClient || hiringRequest.client;
        const effectiveRequestForAbac = {
            ...(hiringRequest?.toObject ? hiringRequest.toObject() : hiringRequest),
            client: effectiveClient
        };

        if (isHiringRequestAdmin(user) || hasGlobalRequisitionPermission(user, action)) {
            return matchesTABacHiringRequest({
                companyId,
                user,
                hiringRequest: effectiveRequestForAbac,
                action
            });
        }

        const userId = String(user._id);
        const sharedAssignedIds = Array.isArray(shareEntry.assignedUsers)
            ? shareEntry.assignedUsers.map((assignedUser) => String(assignedUser?._id || assignedUser))
            : [];
        const sharedAnalyticsIds = Array.isArray(shareEntry.analyticsViewers)
            ? shareEntry.analyticsViewers.map((viewer) => String(viewer?._id || viewer))
            : [];
        const sharedPanelIds = Array.isArray(shareEntry.interviewPanel)
            ? shareEntry.interviewPanel.map((panelUser) => String(panelUser?._id || panelUser))
            : [];
        const assignedClientNames = getAssignedClientNames(user).map(normalizeClientName);
        const matchesSharedClient = Boolean(effectiveClient) && assignedClientNames.includes(normalizeClientName(effectiveClient));

        let isInterviewer = false;
        if (action === 'view') {
            const mongoose = require('mongoose');
            const Candidate = mongoose.model('Candidate');
            const count = await Candidate.countDocuments({
                hiringRequestId: hiringRequest._id,
                $or: [
                    { 'interviewRounds.assignedTo': user._id },
                    { 'interviewRounds.evaluatedBy': user._id }
                ],
                isDeleted: { $ne: true }
            });
            isInterviewer = count > 0;
        }

        const hasSharedAssignment = sharedAssignedIds.includes(userId)
            || matchesSharedClient
            || (action === 'view' && (sharedAnalyticsIds.includes(userId) || sharedPanelIds.includes(userId) || isInterviewer));

        if (!hasSharedAssignment) {
            return false;
        }

        const isSharedAnalyticsViewer = action === 'view' && sharedAnalyticsIds.includes(userId);
        if (!hasAssignedRequisitionPermission(user, action) && !isInterviewer && !isSharedAnalyticsViewer) {
            return false;
        }

        return matchesTABacHiringRequest({
            companyId,
            user,
            hiringRequest: effectiveRequestForAbac,
            action
        });
    }

    if (isHiringRequestAdmin(user) || hasGlobalRequisitionPermission(user, action)) {
        return matchesTABacHiringRequest({
            companyId,
            user,
            hiringRequest,
            action
        });
    }

    let isInterviewer = false;
    if (action === 'view') {
        const mongoose = require('mongoose');
        const Candidate = mongoose.model('Candidate');
        const count = await Candidate.countDocuments({
            companyId,
            hiringRequestId: hiringRequest._id,
            $or: [
                { 'interviewRounds.assignedTo': user._id },
                { 'interviewRounds.evaluatedBy': user._id }
            ],
            isDeleted: { $ne: true }
        });
        if (count > 0) {
            isInterviewer = true;
        }
    }

    const isDirectAnalyticsViewer = action === 'view'
        && Array.isArray(hiringRequest.analyticsViewers)
        && hiringRequest.analyticsViewers.some((viewer) => String(viewer?._id || viewer) === String(user._id));

    if (!hasAssignedRequisitionPermission(user, action) && !isInterviewer && !isDirectAnalyticsViewer) {
        return false;
    }

    const userId = String(user._id);
    let hasBaseAccess = false;
    if (isInterviewer) {
        hasBaseAccess = true;
    }

    if (!hasBaseAccess && String(hiringRequest.createdBy?._id || hiringRequest.createdBy || '') === userId) {
        hasBaseAccess = true;
    }

    if (!hasBaseAccess && String(hiringRequest.ownership?.hiringManager?._id || hiringRequest.ownership?.hiringManager || '') === userId) {
        hasBaseAccess = true;
    }

    const assignedUserIds = Array.isArray(hiringRequest.assignedUsers)
        ? hiringRequest.assignedUsers.map((assignedUser) => String(assignedUser?._id || assignedUser))
        : [];
    if (!hasBaseAccess && assignedUserIds.includes(userId)) {
        hasBaseAccess = true;
    }

    if (action === 'view') {
        const analyticsViewerIds = Array.isArray(hiringRequest.analyticsViewers)
            ? hiringRequest.analyticsViewers.map((viewer) => String(viewer?._id || viewer))
            : [];
        if (!hasBaseAccess && analyticsViewerIds.includes(userId)) {
            hasBaseAccess = true;
        }

        const interviewPanelIds = Array.isArray(hiringRequest.ownership?.interviewPanel)
            ? hiringRequest.ownership.interviewPanel.map((panelUser) => String(panelUser?._id || panelUser))
            : [];
        if (!hasBaseAccess && interviewPanelIds.includes(userId)) {
            hasBaseAccess = true;
        }
    }

    if (!hasBaseAccess) {
        hasBaseAccess = hasAssignedClientAccess(hiringRequest, user);
    }

    if (!hasBaseAccess) {
        return false;
    }

    return matchesTABacHiringRequest({
        companyId,
        user,
        hiringRequest,
        action
    });
};

module.exports = {
    buildAccessibleHiringRequestQuery,
    canAccessHiringRequest,
    getAssignedClientNames,
    getUserPermissionKeys,
    hasAssignedClientAccess,
    hasGlobalRequisitionPermission,
    isHiringRequestAdmin
};
