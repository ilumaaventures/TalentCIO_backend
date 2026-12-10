const Permission = require('../modules/user/permission.model');
const permissionConfig = require('../config/permissions');
const {
    assignPermissionsToAdminRoles,
    assignPermissionsToRolesByName
} = require('./adminPermissionAssignment');

const LEGACY_PERMISSION_REPLACEMENTS = {
    'ta.application.read': 'ta.candidate.view',
    'ta.application.create': 'ta.candidate.manage.assigned',
    'ta.application.update': 'ta.candidate.manage.assigned',
    'ta.application.delete': 'ta.candidate.manage.assigned',
    'ta.application.manage.assigned': 'ta.candidate.manage.assigned',
    'ta.application.manage.all': 'ta.candidate.manage.all',
    'ta.candidate.view.client_name': 'ta.requisition.view.client_name',
    'ta.client.confidential.view': 'ta.requisition.view.client_name',
    'ta.candidate.view.pii': 'ta.candidate.sensitive.view',
    'ta.candidate.resume.download': 'ta.resume.download',
    'ta.candidate.evaluate_round': 'ta.interview.evaluate',
    'ta.config.manage': 'ta.config.edit',
    'ta.offer.create': 'ta.candidate.make_decision',
    'ta.offer.view': 'ta.candidate.make_decision',
    'ta.offer.approve': 'ta.candidate.make_decision',
    'ta.offer.revoke': 'ta.candidate.make_decision'
};

const LEGACY_REMOVED_PERMISSION_KEYS = [
    'ta.analytics.requisition',
    'ta.interview.schedule',
    ...Object.keys(LEGACY_PERMISSION_REPLACEMENTS)
];
const ANNOUNCEMENT_MANAGER_ROLE_NAMES = ['Admin', 'Manager', 'HR Admin', 'System Admin'];

const syncPermissions = async () => {
    try {
        console.log('Syncing permissions...');
        
        // Clean up any corrupted permissions with null or empty key
        await Permission.deleteMany({ $or: [{ key: null }, { key: '' }, { key: { $exists: false } }] });

        // 1. Batch upsert permissions from config in a single MongoDB bulkWrite
        if (permissionConfig.length > 0) {
            await Permission.bulkWrite(
                permissionConfig.map((perm) => ({
                    updateOne: {
                        filter: { key: perm.key },
                        update: {
                            $set: {
                                module: perm.module,
                                description: perm.description,
                                isDeprecated: false
                            },
                            $setOnInsert: { key: perm.key }
                        },
                        upsert: true
                    }
                })),
                { ordered: false }
            );
        }

        // 3. We will NOT mark permissions not in config as deprecated, 
        // to preserve any custom permissions added via UI, Compass, or other scripts.

        const Role = require('../modules/user/role.model');
        const legacyPermissions = await Permission.find({
            key: { $in: LEGACY_REMOVED_PERMISSION_KEYS }
        }).select('_id key');

        if (legacyPermissions.length > 0) {
            const legacyPermissionIds = legacyPermissions.map(permission => permission._id);
            const legacyPermissionIdSet = new Set(legacyPermissionIds.map((permissionId) => String(permissionId)));
            const replacementKeys = Array.from(new Set(
                legacyPermissions
                    .map((permission) => LEGACY_PERMISSION_REPLACEMENTS[permission.key])
                    .filter(Boolean)
            ));
            const replacementPermissions = replacementKeys.length > 0
                ? await Permission.find({ key: { $in: replacementKeys } }).select('_id key')
                : [];
            const replacementIdByKey = replacementPermissions.reduce((accumulator, permission) => {
                accumulator[permission.key] = permission._id;
                return accumulator;
            }, {});

            const rolesNeedingMigration = await Role.find({
                permissions: { $in: legacyPermissionIds }
            }).select('_id permissions');

            for (const role of rolesNeedingMigration) {
                const currentPermissions = Array.isArray(role.permissions) ? role.permissions : [];
                const currentPermissionIdSet = new Set(currentPermissions.map((permissionId) => String(permissionId)));
                const finalPermissionIds = [];
                const finalPermissionIdSet = new Set();

                currentPermissions.forEach((permissionId) => {
                    const permissionIdString = String(permissionId);
                    if (legacyPermissionIdSet.has(permissionIdString) || finalPermissionIdSet.has(permissionIdString)) {
                        return;
                    }

                    finalPermissionIdSet.add(permissionIdString);
                    finalPermissionIds.push(permissionId);
                });

                legacyPermissions.forEach((legacyPermission) => {
                    if (!currentPermissionIdSet.has(String(legacyPermission._id))) {
                        return;
                    }

                    const replacementKey = LEGACY_PERMISSION_REPLACEMENTS[legacyPermission.key];
                    const replacementId = replacementKey ? replacementIdByKey[replacementKey] : null;
                    const replacementIdString = replacementId ? String(replacementId) : null;
                    if (replacementIdString && !finalPermissionIdSet.has(replacementIdString)) {
                        finalPermissionIdSet.add(replacementIdString);
                        finalPermissionIds.push(replacementId);
                    }
                });

                await Role.updateOne(
                    { _id: role._id },
                    { $set: { permissions: finalPermissionIds } }
                );
            }

            await Permission.updateMany(
                { _id: { $in: legacyPermissionIds } },
                { $set: { isDeprecated: true } }
            );

            console.log(`Deprecated and detached legacy permissions: ${legacyPermissions.map(permission => permission.key).join(', ')}`);
        }

        // 4. Auto-assign ALL permissions in the database to the Admin role
        const allPermsInDb = await Permission.find({}).select('_id');
        const allDbPermissionIds = allPermsInDb.map(p => p._id);

        const adminPermissionAssignment = await assignPermissionsToAdminRoles(allDbPermissionIds);
        if (adminPermissionAssignment.matchedCount > 0) {
            console.log(`Updated admin roles by ensuring all ${allDbPermissionIds.length} DB permissions are assigned.`);
        } else {
            console.warn('No admin roles found. Skipping auto-assignment.');
        }

        const settingsPermissions = await Permission.find({
            key: {
                $in: [
                    'settings.email.view',
                    'settings.email.manage',
                    'settings.notification.view',
                    'settings.notification.manage'
                ]
            }
        }).select('_id');

        if (settingsPermissions.length > 0) {
            const hrAdminAssignment = await assignPermissionsToRolesByName(
                ['HR Admin'],
                settingsPermissions.map((permission) => permission._id)
            );
            if (hrAdminAssignment.matchedCount > 0) {
                console.log('Updated HR Admin roles with settings permissions.');
            }
        }

        const announcementPermissions = await Permission.find({
            key: {
                $in: [
                    'announcement.manage',
                    'announcement.react',
                    'announcement.comment',
                    'announcement.reactions.view'
                ]
            }
        }).select('_id');

        if (announcementPermissions.length > 0) {
            const announcementRoleAssignment = await assignPermissionsToRolesByName(
                ANNOUNCEMENT_MANAGER_ROLE_NAMES,
                announcementPermissions.map((permission) => permission._id)
            );

            if (announcementRoleAssignment.matchedCount > 0) {
                console.log('Updated announcement manager roles with announcement permissions.');
            }
        }

        const hrEmailPermission = await Permission.findOne({ key: 'hr_email.send' }).select('_id');
        if (hrEmailPermission) {
            const hrEmailRoleAssignment = await assignPermissionsToRolesByName(
                ['HR Admin', 'HR Manager'],
                [hrEmailPermission._id]
            );

            if (hrEmailRoleAssignment.matchedCount > 0) {
                console.log('Updated HR roles with hr_email.send permission.');
            }
        }

        const payrollCalculatorPerm = await Permission.findOne({ key: 'payroll.calculator.view' }).select('_id');
        if (payrollCalculatorPerm) {
            const assignment = await assignPermissionsToRolesByName(
                ['HR Admin', 'HR Manager'],
                [payrollCalculatorPerm._id]
            );
            if (assignment.matchedCount > 0) {
                console.log('Updated HR roles with payroll.calculator.view permission.');
            }
        }

        const payrollConfigPerm = await Permission.findOne({ key: 'payroll.config.manage' }).select('_id');
        if (payrollConfigPerm) {
            const assignment = await assignPermissionsToRolesByName(
                ['HR Admin'],
                [payrollConfigPerm._id]
            );
            if (assignment.matchedCount > 0) {
                console.log('Updated HR Admin role with payroll.config.manage permission.');
            }
        }

        const payrollSalaryViewPerm = await Permission.findOne({ key: 'payroll.salary.view' }).select('_id');
        if (payrollSalaryViewPerm) {
            const assignment = await assignPermissionsToRolesByName(
                ['HR Admin', 'HR Manager'],
                [payrollSalaryViewPerm._id]
            );
            if (assignment.matchedCount > 0) {
                console.log('Updated HR Admin/Manager roles with payroll.salary.view permission.');
            }
        }

        const payrollSalaryManagePerm = await Permission.findOne({ key: 'payroll.salary.manage' }).select('_id');
        if (payrollSalaryManagePerm) {
            const assignment = await assignPermissionsToRolesByName(
                ['HR Admin'],
                [payrollSalaryManagePerm._id]
            );
            if (assignment.matchedCount > 0) {
                console.log('Updated HR Admin role with payroll.salary.manage permission.');
            }
        }

        // Clean up deprecated employee.revision.view permission
        await Permission.deleteMany({ key: 'employee.revision.view' });

        const revisionManagePerms = await Permission.find({
            key: { $in: ['employee.revision.manage', 'employee.revision.create', 'employee.revision.update', 'employee.revision.cancel'] }
        }).select('_id');
        if (revisionManagePerms.length > 0) {
            const assignment = await assignPermissionsToRolesByName(
                ['HR Admin', 'HR Manager'],
                revisionManagePerms.map(p => p._id)
            );
            if (assignment.matchedCount > 0) {
                console.log('Updated HR Admin/Manager roles with employee revision management permissions.');
            }
        }

        // Assign PMS permissions to Admin, HR, Manager, and Employee roles
        const allPmsPerms = await Permission.find({ key: { $regex: /^pms\./ } }).select('_id');
        if (allPmsPerms.length > 0) {
            const pmsIds = allPmsPerms.map(p => p._id);
            await assignPermissionsToAdminRoles(pmsIds);
            await assignPermissionsToRolesByName(['HR Admin', 'HR Manager'], pmsIds);

            // Assign simplified reporting manager permissions to Manager role
            const managerPerms = await Permission.find({
                key: { $in: [
                    'pms.manage.team',
                    'pms.view.only',
                    'pms.manager_review.submit',
                    'pms.continuous_feedback.use',
                    'pms.feedback_360.manage',
                    'pms.goal.create',
                    'pms.self_review.submit',
                    'pms.view'
                ] }
            }).select('_id');
            if (managerPerms.length > 0) {
                await assignPermissionsToRolesByName(['Manager'], managerPerms.map(p => p._id));
            }

            // Assign view.only to Employee and general roles
            const employeeViewPerm = await Permission.findOne({ key: 'pms.view.only' }).select('_id');
            if (employeeViewPerm) {
                await assignPermissionsToRolesByName(['Employee', 'User'], [employeeViewPerm._id]);
            }
        }

        // Assign timesheet.view_assigned to Manager role
        const timesheetAssignedPerm = await Permission.findOne({ key: 'timesheet.view_assigned' }).select('_id');
        if (timesheetAssignedPerm) {
            const assignment = await assignPermissionsToRolesByName(
                ['Manager'],
                [timesheetAssignedPerm._id]
            );
            if (assignment.matchedCount > 0) {
                console.log('Updated Manager role with timesheet.view_assigned permission.');
            }
        }

        console.log('Permissions synced successfully.');
    } catch (error) {
        console.error('Error syncing permissions:', error);
    }
};

module.exports = syncPermissions;
