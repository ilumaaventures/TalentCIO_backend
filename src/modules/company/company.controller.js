const crypto = require('crypto');
const mongoose = require('mongoose');
const Company = require('../company/company.model');
const User = require('../user/user.model');
const Role = require('../user/role.model');
const { invalidateTenantCache } = require('../../common/middleware/tenantMiddleware');
const { invalidateAuthUserCache } = require('../../common/middleware/authMiddleware');
const { invalidatePublicCompanyCache } = require('../auth/public.controller');
const Permission = require('../user/permission.model');
const ActivityLog = require('../system/activityLog.model');
const Attendance = require('../attendance/model/attendance.model');
const LeaveRequest = require('../leave/model/leaveRequest.model');
const { cloudinary } = require('../../config/cloudinary');
const { normalizeEnabledModules } = require('../company/enabledModules');
const {
    normalizeShiftList,
    DEFAULT_SHIFT_CODE,
    DEFAULT_ATTENDANCE_MODE
} = require('../attendance/attendancePolicy');

const DEFAULT_WORKSPACE_LOGO_MODE = 'talentcio';
const WORKSPACE_LOGO_MODES = new Set(['talentcio', 'company', 'none']);
const DEFAULT_WORKSPACE_LOGO_ALIGNMENT = 'left';
const WORKSPACE_LOGO_ALIGNMENTS = new Set(['left', 'center', 'right']);
const DEFAULT_WORKSPACE_LOGO_SIZE = 140;
const MIN_WORKSPACE_LOGO_SIZE = 80;
const MAX_WORKSPACE_LOGO_SIZE = 170;

const normalizeWorkspaceLogoMode = (value) => {
    const normalized = String(value || '').trim().toLowerCase();
    return WORKSPACE_LOGO_MODES.has(normalized)
        ? normalized
        : DEFAULT_WORKSPACE_LOGO_MODE;
};

const normalizeWorkspaceLogoAlignment = (value) => {
    const normalized = String(value || '').trim().toLowerCase();
    return WORKSPACE_LOGO_ALIGNMENTS.has(normalized)
        ? normalized
        : DEFAULT_WORKSPACE_LOGO_ALIGNMENT;
};

const normalizeWorkspaceLogoSize = (value) => {
    const parsed = Number.parseInt(value, 10);
    if (!Number.isFinite(parsed)) {
        return DEFAULT_WORKSPACE_LOGO_SIZE;
    }

    return Math.min(Math.max(parsed, MIN_WORKSPACE_LOGO_SIZE), MAX_WORKSPACE_LOGO_SIZE);
};

const logActivity = async (action, entity, entityId, admin, companyId = null, details = {}) => {
    try {
        await ActivityLog.create({
            action, entity, entityId,
            performedBy: { id: admin._id, name: admin.name, email: admin.email },
            companyId,
            details,
        });
    } catch (e) { /* non-blocking */ }
};

const normalizeCompanyResponse = (company) => {
    if (!company) return company;

    const normalizedCompany = company.toObject ? company.toObject() : { ...company };
    normalizedCompany.enabledModules = normalizeEnabledModules(normalizedCompany.enabledModules || []);
    return normalizedCompany;
};

// GET /api/superadmin/companies
const getAllCompanies = async (req, res) => {
    try {
        const { page = 1, limit = 20, search = '', status = '' } = req.query;
        const filter = {};
        if (search) filter.$or = [
            { name: { $regex: search, $options: 'i' } },
            { subdomain: { $regex: search, $options: 'i' } },
            { email: { $regex: search, $options: 'i' } },
        ];
        if (status) filter.status = status;

        const total = await Company.countDocuments(filter);
        const companies = await Company.find(filter)
            .populate('planId', 'name price billingCycle')
            .sort({ createdAt: -1 })
            .skip((page - 1) * limit)
            .limit(Number(limit));

        res.json({
            companies: companies.map(normalizeCompanyResponse),
            total,
            page: Number(page),
            totalPages: Math.ceil(total / limit)
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// GET /api/superadmin/companies/:id
const getCompanyById = async (req, res) => {
    try {
        const company = await Company.findById(req.params.id).populate('planId', 'name price billingCycle');
        if (!company) return res.status(404).json({ message: 'Company not found' });
        const userCount = await User.countDocuments({ companyId: company._id });
        const activeUserCount = await User.countDocuments({ companyId: company._id, isActive: true });
        res.json({ ...normalizeCompanyResponse(company), userCount, activeUserCount });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// POST /api/superadmin/companies
const createCompany = async (req, res) => {
    try {
        const { adminUser, ...companyData } = req.body;

        if (!adminUser || !adminUser.email || !adminUser.password || !adminUser.firstName || !adminUser.lastName) {
            return res.status(400).json({ message: 'Admin user details are mandatory for creating a company.' });
        }

        // Validate allowedDomains if provided
        if (companyData.allowedDomains && Array.isArray(companyData.allowedDomains) && companyData.allowedDomains.length > 0) {
            const adminEmailDomain = adminUser.email.split('@')[1];
            if (!companyData.allowedDomains.includes(adminEmailDomain)) {
                return res.status(400).json({ message: `Admin email domain '@${adminEmailDomain}' is not in the allowed domains list: ${companyData.allowedDomains.join(', ')}` });
            }
        }

        // 1. Pre-flight Validation
        if (!companyData.subdomain || typeof companyData.subdomain !== 'string' || !companyData.subdomain.trim()) {
            return res.status(400).json({ message: 'Subdomain is required.' });
        }
        companyData.subdomain = companyData.subdomain.trim().toLowerCase();

        const existingSubdomain = await Company.findOne({ subdomain: companyData.subdomain });
        if (existingSubdomain) {
            return res.status(400).json({ message: `Subdomain '${companyData.subdomain}' is already taken. Please choose another one.` });
        }

        if (!companyData.planId || (typeof companyData.planId === 'string' && !companyData.planId.trim())) {
            companyData.planId = null;
        }

        if (companyData.enabledModules) {
            companyData.enabledModules = normalizeEnabledModules(companyData.enabledModules);
        }

        if (companyData.settings?.payrollIntegration) {
            const nextPayrollIntegration = sanitizePayrollIntegrationSettings(
                companyData.settings.payrollIntegration,
                {}
            );

            if (nextPayrollIntegration.enabled && !nextPayrollIntegration.externalTenantId) {
                return res.status(400).json({
                    message: 'External Tenant ID is required when payroll integration is enabled.'
                });
            }

            if (nextPayrollIntegration.enabled && !nextPayrollIntegration.accessToken) {
                return res.status(400).json({
                    message: 'Access Token is required when payroll integration is enabled.'
                });
            }

            if (nextPayrollIntegration.encryptPayloads && !nextPayrollIntegration.encryptionSecret) {
                return res.status(400).json({
                    message: 'Encryption Secret is required when encrypted payroll responses are enabled.'
                });
            }

            if (nextPayrollIntegration.enabled && nextPayrollIntegration.externalTenantId) {
                const existingTenantOwner = await Company.findOne({
                    'settings.payrollIntegration.enabled': true,
                    'settings.payrollIntegration.externalTenantId': nextPayrollIntegration.externalTenantId
                }).select('_id name subdomain');

                if (existingTenantOwner) {
                    return res.status(400).json({
                        message: `Payroll tenant ID '${nextPayrollIntegration.externalTenantId}' is already assigned to ${existingTenantOwner.name} (${existingTenantOwner.subdomain}).`
                    });
                }
            }

            companyData.settings.payrollIntegration = nextPayrollIntegration;
        }

        // 2. Creation Process
        if (companyData.status === 'Trial' && !companyData.trialEndsAt) {
            const plan = companyData.planId ? await require('../plan/plan.model').findById(companyData.planId) : null;
            const trialDays = plan ? plan.trialDays : 14;
            companyData.trialEndsAt = new Date(Date.now() + trialDays * 24 * 60 * 60 * 1000);
        }

        const company = await Company.create(companyData);
        let adminRole = null;
        let createdUser = null;

        try {
            // Create Admin role for the company with all permissions
            const allPermissions = await Permission.find({});
            const permissionIds = allPermissions.map(p => p._id);

            adminRole = await Role.create({
                name: 'Admin',
                companyId: company._id,
                permissions: permissionIds,
                isSystem: true
            });

            // Create initial admin user
            createdUser = await User.create({
                firstName: adminUser.firstName,
                lastName: adminUser.lastName,
                email: adminUser.email,
                password: adminUser.password,
                companyId: company._id,
                roles: [adminRole._id],
                isActive: true,
                isPasswordResetRequired: false
            });

            await logActivity('COMPANY_CREATED', 'Company', company._id, req.superAdmin, company._id, { name: company.name, subdomain: company.subdomain });
            res.status(201).json(normalizeCompanyResponse(company));

        } catch (innerErr) {
            // Manual Rollback on failure
            if (createdUser) await User.findByIdAndDelete(createdUser._id);
            if (adminRole) await Role.findByIdAndDelete(adminRole._id);
            if (company) await Company.findByIdAndDelete(company._id);

            throw innerErr; // re-throw to be caught by outer catch
        }

    } catch (err) {
        if (err.code === 11000) {
            console.error('Duplicate Key Error details:', err);
            return res.status(400).json({ message: 'Subdomain or Email already exists', details: err.message });
        }
        res.status(500).json({ message: err.message });
    }
};

// Helper to flatten nested objects for Mongoose $set updates
const flattenObject = (obj, prefix = '') => {
    return Object.keys(obj).reduce((acc, k) => {
        const pre = prefix.length ? prefix + '.' : '';
        if (typeof obj[k] === 'object' && obj[k] !== null && !Array.isArray(obj[k])) {
            Object.assign(acc, flattenObject(obj[k], pre + k));
        } else {
            acc[pre + k] = obj[k];
        }
        return acc;
    }, {});
};

const normalizeStringArray = (value) => (
    Array.isArray(value)
        ? [...new Set(value.map((item) => String(item || '').trim()).filter(Boolean))]
        : []
);

const normalizeTrimmedString = (value = '') => String(value || '').trim();

const toBoolean = (value, fallback = false) => {
    if (value === undefined) return fallback;
    return value === true || value === 'true' || value === 'True' || value === 1 || value === '1';
};

const sanitizePayrollIntegrationSettings = (incoming = {}, current = {}) => ({
    enabled: toBoolean(incoming?.enabled, current?.enabled ?? false),
    externalTenantId: normalizeTrimmedString(incoming?.externalTenantId ?? current?.externalTenantId),
    accessToken: normalizeTrimmedString(incoming?.accessToken ?? current?.accessToken),
    encryptPayloads: toBoolean(incoming?.encryptPayloads, current?.encryptPayloads ?? false),
    encryptionSecret: normalizeTrimmedString(incoming?.encryptionSecret ?? current?.encryptionSecret),
    webhookUrl: normalizeTrimmedString(incoming?.webhookUrl ?? current?.webhookUrl),
    webhookSecret: normalizeTrimmedString(incoming?.webhookSecret ?? current?.webhookSecret),
    syncMode: incoming?.syncMode && ['all', 'selected'].includes(incoming.syncMode) ? incoming.syncMode : (current?.syncMode || 'selected'),
    allowedEmployeeIds: Array.isArray(incoming?.allowedEmployeeIds) ? incoming.allowedEmployeeIds : (current?.allowedEmployeeIds || [])
});

const sanitizeAttendanceSelfService = (incoming = {}, current = {}) => ({
    weeklyOff: toBoolean(incoming?.weeklyOff, current?.weeklyOff ?? true),
    flexWeeklyOff: toBoolean(incoming?.flexWeeklyOff, current?.flexWeeklyOff ?? true),
    workingHours: toBoolean(incoming?.workingHours, current?.workingHours ?? true),
    defaultAttendanceMode: toBoolean(incoming?.defaultAttendanceMode, current?.defaultAttendanceMode ?? true),
    attendanceShifts: toBoolean(incoming?.attendanceShifts, current?.attendanceShifts ?? true),
    exportFormat: toBoolean(incoming?.exportFormat, current?.exportFormat ?? true),
    locationRules: toBoolean(incoming?.locationRules, current?.locationRules ?? true),
    ipRules: toBoolean(incoming?.ipRules, current?.ipRules ?? true)
});

const sanitizeAttendanceSettings = (incoming = {}, current = {}) => {
    const base = {
        ...(current || {}),
        ...(incoming || {})
    };

    const workingHours = Math.max(Number(base.workingHours) || Number(current?.workingHours) || 8, 1);
    const attendanceShifts = normalizeShiftList({
        attendanceShifts: incoming.attendanceShifts !== undefined
            ? incoming.attendanceShifts
            : current?.attendanceShifts,
        workingHours
    });
    const requestedShiftCode = String(
        base.defaultShiftCode || current?.defaultShiftCode || DEFAULT_SHIFT_CODE
    ).trim().toLowerCase();
    const defaultShiftCode = attendanceShifts.some((shift) => shift.code === requestedShiftCode)
        ? requestedShiftCode
        : (attendanceShifts[0]?.code || DEFAULT_SHIFT_CODE);
    const latitude = base.coordinates?.lat !== undefined && base.coordinates?.lat !== ''
        ? Number(base.coordinates.lat)
        : undefined;
    const longitude = base.coordinates?.lng !== undefined && base.coordinates?.lng !== ''
        ? Number(base.coordinates.lng)
        : undefined;

    return {
        ...(current || {}),
        ...(incoming || {}),
        weeklyOff: normalizeStringArray(base.weeklyOff).length > 0
            ? normalizeStringArray(base.weeklyOff)
            : ['Saturday', 'Sunday'],
        workingHours,
        selfService: sanitizeAttendanceSelfService(base.selfService, current?.selfService),
        defaultShiftCode,
        defaultAttendanceMode: base.defaultAttendanceMode === 'present_only'
            ? 'present_only'
            : DEFAULT_ATTENDANCE_MODE,
        attendanceShifts,
        exportFormat: String(base.exportFormat || current?.exportFormat || 'Standard'),
        halfDayAllowed: toBoolean(base.halfDayAllowed, current?.halfDayAllowed ?? true),
        requireLocationCheckIn: toBoolean(base.requireLocationCheckIn, current?.requireLocationCheckIn ?? false),
        requireLocationCheckOut: toBoolean(base.requireLocationCheckOut, current?.requireLocationCheckOut ?? false),
        requireLocationTimesheet: toBoolean(base.requireLocationTimesheet, current?.requireLocationTimesheet ?? false),
        locationCheck: toBoolean(base.locationCheck, current?.locationCheck ?? false),
        ipCheck: toBoolean(base.ipCheck, current?.ipCheck ?? false),
        allowedRadius: Math.max(Number(base.allowedRadius) || Number(current?.allowedRadius) || 200, 1),
        coordinates: {
            ...(current?.coordinates || {}),
            ...(Number.isFinite(latitude) ? { lat: latitude } : {}),
            ...(Number.isFinite(longitude) ? { lng: longitude } : {})
        },
        allowedIps: normalizeStringArray(base.allowedIps),
        flexWeeklyOff: {
            enabled: toBoolean(base.flexWeeklyOff?.enabled, current?.flexWeeklyOff?.enabled ?? false),
            allowPastDays: toBoolean(base.flexWeeklyOff?.allowPastDays, current?.flexWeeklyOff?.allowPastDays ?? true),
            allowedDay: String(base.flexWeeklyOff?.allowedDay || current?.flexWeeklyOff?.allowedDay || 'Custom (Employee Chooses)'),
            allowedDays: normalizeStringArray(base.flexWeeklyOff?.allowedDays || current?.flexWeeklyOff?.allowedDays || [base.flexWeeklyOff?.allowedDay || 'Custom (Employee Chooses)']),
            allowedCount: Math.max(1, Number(base.flexWeeklyOff?.allowedCount) || Number(current?.flexWeeklyOff?.allowedCount) || 2),
            targetRoles: normalizeStringArray(base.flexWeeklyOff?.targetRoles || current?.flexWeeklyOff?.targetRoles),
            targetEmploymentTypes: normalizeStringArray(base.flexWeeklyOff?.targetEmploymentTypes || current?.flexWeeklyOff?.targetEmploymentTypes),
            targetUserIds: normalizeStringArray(base.flexWeeklyOff?.targetUserIds || current?.flexWeeklyOff?.targetUserIds),
            rolePolicies: Array.isArray(base.flexWeeklyOff?.rolePolicies)
                ? base.flexWeeklyOff.rolePolicies.map((rp) => ({
                    roleId: String(rp.roleId || rp.roleName || ''),
                    roleName: String(rp.roleName || rp.roleId || ''),
                    enabled: Boolean(rp.enabled),
                    isCustom: rp.isCustom !== undefined ? Boolean(rp.isCustom) : true,
                    allowedCount: Math.max(1, Number(rp.allowedCount) || 2),
                    allowedDay: String(rp.allowedDay || 'Custom (Employee Chooses)'),
                    allowedDays: normalizeStringArray(rp.allowedDays || [rp.allowedDay || 'Custom (Employee Chooses)'])
                }))
                : (current?.flexWeeklyOff?.rolePolicies || []),
            employmentTypePolicies: Array.isArray(base.flexWeeklyOff?.employmentTypePolicies)
                ? base.flexWeeklyOff.employmentTypePolicies.map((ep) => ({
                    employmentType: String(ep.employmentType || ''),
                    enabled: Boolean(ep.enabled),
                    isCustom: ep.isCustom !== undefined ? Boolean(ep.isCustom) : true,
                    allowedCount: Math.max(1, Number(ep.allowedCount) || 2),
                    allowedDay: String(ep.allowedDay || 'Custom (Employee Chooses)'),
                    allowedDays: normalizeStringArray(ep.allowedDays || [ep.allowedDay || 'Custom (Employee Chooses)'])
                }))
                : (current?.flexWeeklyOff?.employmentTypePolicies || []),
            combinedPolicies: Array.isArray(base.flexWeeklyOff?.combinedPolicies)
                ? base.flexWeeklyOff.combinedPolicies.map((cp) => ({
                    roleId: String(cp.roleId || cp.roleName || ''),
                    roleName: String(cp.roleName || cp.roleId || ''),
                    employmentType: String(cp.employmentType || ''),
                    enabled: Boolean(cp.enabled),
                    isCustom: cp.isCustom !== undefined ? Boolean(cp.isCustom) : true,
                    allowedCount: Math.max(1, Number(cp.allowedCount) || 2),
                    allowedDay: String(cp.allowedDay || 'Custom (Employee Chooses)'),
                    allowedDays: normalizeStringArray(cp.allowedDays || [cp.allowedDay || 'Custom (Employee Chooses)'])
                }))
                : (current?.flexWeeklyOff?.combinedPolicies || [])
        }
    };
};

const buildCompanyEditableAttendanceInput = (incoming = {}, current = {}) => {
    const controls = sanitizeAttendanceSelfService(current?.selfService, current?.selfService);
    const editable = {};

    if (controls.weeklyOff && incoming.weeklyOff !== undefined) {
        editable.weeklyOff = incoming.weeklyOff;
    }
    const isFlexWeeklyOffAllowedBySuperAdmin = controls.weeklyOff !== false && controls.flexWeeklyOff !== false;
    if (incoming.flexWeeklyOff !== undefined) {
        if (!isFlexWeeklyOffAllowedBySuperAdmin) {
            editable.flexWeeklyOff = {
                ...(incoming.flexWeeklyOff || {}),
                enabled: false
            };
        } else {
            editable.flexWeeklyOff = incoming.flexWeeklyOff;
        }
    }
    if (controls.workingHours && incoming.workingHours !== undefined) {
        editable.workingHours = incoming.workingHours;
    }
    if (controls.defaultAttendanceMode) {
        if (incoming.defaultAttendanceMode !== undefined) {
            editable.defaultAttendanceMode = incoming.defaultAttendanceMode;
        }
        if (incoming.defaultShiftCode !== undefined) {
            editable.defaultShiftCode = incoming.defaultShiftCode;
        }
    }
    if (controls.attendanceShifts) {
        if (incoming.attendanceShifts !== undefined) {
            editable.attendanceShifts = incoming.attendanceShifts;
        }
        if (incoming.defaultShiftCode !== undefined) {
            editable.defaultShiftCode = incoming.defaultShiftCode;
        }
    }
    if (controls.exportFormat && incoming.exportFormat !== undefined) {
        editable.exportFormat = incoming.exportFormat;
    }
    if (controls.locationRules) {
        ['requireLocationCheckIn', 'requireLocationCheckOut', 'requireLocationTimesheet', 'locationCheck', 'allowedRadius', 'coordinates']
            .forEach((key) => {
                if (incoming[key] !== undefined) {
                    editable[key] = incoming[key];
                }
            });
    }
    if (controls.ipRules) {
        ['ipCheck', 'allowedIps'].forEach((key) => {
            if (incoming[key] !== undefined) {
                editable[key] = incoming[key];
            }
        });
    }

    return editable;
};

// PUT /api/superadmin/companies/:id
const updateCompany = async (req, res) => {
    try {
        const rawRequireAttachmentValue =
            req.body.settings?.timesheet?.requireAttachment ??
            req.body.timesheet?.requireAttachment ??
            req.body.settings?.requireAttachment ??
            req.body.requireAttachment;
        const requireAttachmentSource =
            req.body.settings?.timesheet?.requireAttachment !== undefined ? 'settings.timesheet.requireAttachment' :
            req.body.timesheet?.requireAttachment !== undefined ? 'timesheet.requireAttachment' :
            req.body.settings?.requireAttachment !== undefined ? 'settings.requireAttachment' :
            req.body.requireAttachment !== undefined ? 'requireAttachment' :
            'not_provided';
        const incomingTimesheetSettings = req.body.settings?.timesheet || req.body.timesheet || null;

        console.log('[updateCompany] Request received', {
            companyId: req.params.id,
            updatedBy: req.superAdmin?.email || req.superAdmin?._id || 'unknown',
            topLevelKeys: Object.keys(req.body || {}),
            settingsKeys: Object.keys(req.body.settings || {}),
            incomingRequireAttachment: rawRequireAttachmentValue,
            requireAttachmentSource
        });
        console.log('[FULL BODY]', JSON.stringify(req.body, null, 2));
        console.log('[DEBUG] requireAttachment raw value:', rawRequireAttachmentValue);
        console.log(`[updateCompany] Payload for company ${req.params.id}:`, JSON.stringify(req.body, null, 2));

        const company = await Company.findById(req.params.id);
        if (!company) {
            console.warn(`[updateCompany] Company ${req.params.id} not found`);
            return res.status(404).json({ message: 'Company not found' });
        }
        const existingRequireAttachment = company.settings?.timesheet?.requireAttachment;

        console.log('[updateCompany] Current DB snapshot before update', {
            companyId: company._id.toString(),
            currentRequireAttachment: company.settings?.timesheet?.requireAttachment,
            currentTimesheet: company.settings?.timesheet || {}
        });

        // --- Handle basic fields ---
        // NOTE: 'subdomain' is intentionally excluded — it must be immutable after creation
        const fieldsToUpdate = ['name', 'email', 'contactPerson', 'contactPhone', 'industry', 'country', 'timezone', 'status', 'planId', 'allowedDomains', 'enabledModules'];
        fieldsToUpdate.forEach(field => {
            if (req.body[field] !== undefined) {
                if (field === 'planId' && (req.body[field] === "" || (typeof req.body[field] === 'string' && !req.body[field].trim()))) {
                    company[field] = null;
                } else if (field === 'enabledModules') {
                    company[field] = normalizeEnabledModules(req.body[field]);
                } else {
                    company[field] = req.body[field];
                }
            }
        });

        // --- EXPLICITLY handle requireAttachment from multiple possible payload shapes ---
        if (rawRequireAttachmentValue !== undefined) {
            // Ensure the timesheet object exists
            if (!company.settings) company.settings = {};
            if (!company.settings.timesheet) company.settings.timesheet = {};

            company.settings.timesheet.requireAttachment =
                rawRequireAttachmentValue === true ||
                rawRequireAttachmentValue === 'true' ||
                rawRequireAttachmentValue === 'True' ||
                rawRequireAttachmentValue === 1 ||
                rawRequireAttachmentValue === '1';
            company.markModified('settings.timesheet');
            console.log('[updateCompany] Explicitly set requireAttachment', {
                incomingValue: rawRequireAttachmentValue,
                source: requireAttachmentSource,
                normalizedValue: company.settings.timesheet.requireAttachment
            });
        }

        // --- Handle all other settings via flattening ---
        if (req.body.settings) {
            const { timesheet, attendance, payrollIntegration, ...otherSettings } = req.body.settings;

            if (attendance) {
                const currentAttendance = company.settings?.attendance?.toObject
                    ? company.settings.attendance.toObject()
                    : (company.settings?.attendance || {});
                company.settings.attendance = sanitizeAttendanceSettings(attendance, currentAttendance);
                company.markModified('settings.attendance');
            }

            if (payrollIntegration) {
                const currentPayrollIntegration = company.settings?.payrollIntegration?.toObject
                    ? company.settings.payrollIntegration.toObject()
                    : (company.settings?.payrollIntegration || {});
                const nextPayrollIntegration = sanitizePayrollIntegrationSettings(
                    payrollIntegration,
                    currentPayrollIntegration
                );

                if (nextPayrollIntegration.enabled && !nextPayrollIntegration.externalTenantId) {
                    return res.status(400).json({
                        message: 'External Tenant ID is required when payroll integration is enabled.'
                    });
                }

                if (nextPayrollIntegration.enabled && !nextPayrollIntegration.accessToken) {
                    return res.status(400).json({
                        message: 'Access Token is required when payroll integration is enabled.'
                    });
                }

                if (nextPayrollIntegration.encryptPayloads && !nextPayrollIntegration.encryptionSecret) {
                    return res.status(400).json({
                        message: 'Encryption Secret is required when encrypted payroll responses are enabled.'
                    });
                }

                if (nextPayrollIntegration.enabled && nextPayrollIntegration.externalTenantId) {
                    const existingTenantOwner = await Company.findOne({
                        _id: { $ne: company._id },
                        'settings.payrollIntegration.enabled': true,
                        'settings.payrollIntegration.externalTenantId': nextPayrollIntegration.externalTenantId
                    }).select('_id name subdomain');

                    if (existingTenantOwner) {
                        return res.status(400).json({
                            message: `Payroll tenant ID '${nextPayrollIntegration.externalTenantId}' is already assigned to ${existingTenantOwner.name} (${existingTenantOwner.subdomain}).`
                        });
                    }
                }

                if (!company.settings) company.settings = {};
                company.settings.payrollIntegration = nextPayrollIntegration;
                company.markModified('settings.payrollIntegration');
            }

            // Flatten and apply the rest (themeColor, etc.)
            const flattened = flattenObject(otherSettings, 'settings');
            console.log('[updateCompany] Flattened non-timesheet settings', flattened);
            Object.entries(flattened).forEach(([path, value]) => {
                company.set(path, value);
            });

            company.markModified('settings'); // Fallback
        }

        // Handle timesheet settings whether they arrive inside settings or at root level
        if (incomingTimesheetSettings) {
            console.log('[updateCompany] Incoming timesheet settings', incomingTimesheetSettings);
            Object.keys(incomingTimesheetSettings).forEach(key => {
                if (key !== 'requireAttachment') {
                    if (!company.settings) company.settings = {};
                    if (!company.settings.timesheet) company.settings.timesheet = {};
                    company.settings.timesheet[key] = incomingTimesheetSettings[key];
                }
            });
            company.markModified('settings.timesheet');
        }

        if (
            company.settings?.timesheet &&
            company.settings.timesheet.requireAttachment === undefined &&
            existingRequireAttachment !== undefined
        ) {
            company.settings.timesheet.requireAttachment = existingRequireAttachment;
            company.markModified('settings.timesheet');
            console.log('[FIX] Restored missing requireAttachment to', existingRequireAttachment);
        }

        console.log('[updateCompany] Snapshot before save', {
            companyId: company._id.toString(),
            requireAttachmentBeforeSave: company.settings?.timesheet?.requireAttachment,
            timesheetBeforeSave: company.settings?.timesheet || {}
        });

        await company.save();
        invalidateTenantCache(company.subdomain);
        invalidatePublicCompanyCache();
        if (req.body.enabledModules !== undefined) {
            const { clearAllAuthUserCache } = require('../../common/middleware/authMiddleware');
            clearAllAuthUserCache();
            const io = req.app?.get('io');
            if (io) {
                io.emit('company:modules_updated', {
                    companyId: String(company._id),
                    enabledModules: company.enabledModules || []
                });
            }
        }
        console.log('[updateCompany] Save completed', {
            companyId: company._id.toString(),
            requireAttachmentAfterSave: company.settings?.timesheet?.requireAttachment
        });

        // Verify persistence with a fresh lean fetch
        const updated = await Company.findById(company._id).lean();
        console.log('[updateCompany] Fresh DB read after save', {
            companyId: company._id.toString(),
            finalRequireAttachmentInDb: updated.settings?.timesheet?.requireAttachment,
            finalTimesheetInDb: updated.settings?.timesheet || {}
        });

        await logActivity('COMPANY_UPDATED', 'Company', company._id, req.superAdmin, company._id, req.body);
        res.json(normalizeCompanyResponse(company));
    } catch (err) {
        console.error('[updateCompany] ERROR:', err);
        res.status(500).json({ message: err.message });
    }
};

// GET /api/admin/company-settings/attendance
const getOwnAttendanceSettings = async (req, res) => {
    try {
        const company = req.company || await Company.findById(req.companyId).select('name settings.attendance').lean();
        if (!company) {
            return res.status(404).json({ message: 'Company not found' });
        }

        const attendance = sanitizeAttendanceSettings(
            company?.settings?.attendance || {},
            company?.settings?.attendance || {}
        );

        res.json({
            companyId: req.companyId,
            companyName: company.name,
            attendance
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// PUT /api/admin/company-settings/attendance
const updateOwnAttendanceSettings = async (req, res) => {
    try {
        const company = await Company.findById(req.companyId);
        if (!company) {
            return res.status(404).json({ message: 'Company not found' });
        }

        const incomingAttendance =
            req.body?.attendance ||
            req.body?.settings?.attendance ||
            req.body ||
            {};

        if (!company.settings) {
            company.settings = {};
        }

        const currentAttendance = company.settings.attendance?.toObject
            ? company.settings.attendance.toObject()
            : (company.settings.attendance || {});
        const editableAttendanceInput = buildCompanyEditableAttendanceInput(incomingAttendance, currentAttendance);
        company.settings.attendance = sanitizeAttendanceSettings(editableAttendanceInput, currentAttendance);
        company.markModified('settings.attendance');
        await company.save();
        invalidateTenantCache(company.subdomain);

        if (req.body?.resetUserFlexOverrides || incomingAttendance?.resetUserFlexOverrides) {
            await User.updateMany({ companyId: req.companyId }, { $set: { flexWeeklyOffCount: null } });
        }

        const actor = {
            _id: req.user?._id,
            name: `${req.user?.firstName || ''} ${req.user?.lastName || ''}`.trim() || req.user?.email || 'Company Admin',
            email: req.user?.email
        };
        await logActivity(
            'COMPANY_ATTENDANCE_SETTINGS_UPDATED',
            'Company',
            company._id,
            actor,
            company._id,
            { updatedKeys: Object.keys(editableAttendanceInput || {}) }
        );

        res.json({
            message: 'Attendance settings updated successfully',
            attendance: company.settings.attendance
        });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// GET /api/admin/company-settings/branding
const getOwnBrandingSettings = async (req, res) => {
    try {
        const company = await Company.findById(req.companyId)
            .select('name subdomain email contactPerson contactPhone industry country timezone address settings.logo settings.logoPublicId settings.workspaceBranding settings.profile')
            .lean();

        if (!company) {
            return res.status(404).json({ message: 'Company not found' });
        }

        return res.json({
            name: company.name || '',
            subdomain: company.subdomain || '',
            email: company.email || '',
            contactPerson: company.contactPerson || '',
            contactPhone: company.contactPhone || '',
            industry: company.industry || '',
            country: company.country || '',
            timezone: company.timezone || 'Asia/Kolkata',
            address: typeof company.address === 'string' ? company.address : (company.address?.line1 ? `${company.address.line1}${company.address.city ? ', ' + company.address.city : ''}${company.address.state ? ', ' + company.address.state : ''}${company.address.zip ? ' - ' + company.address.zip : ''}` : ''),
            displayMode: normalizeWorkspaceLogoMode(company?.settings?.workspaceBranding?.displayMode),
            logoAlignment: normalizeWorkspaceLogoAlignment(company?.settings?.workspaceBranding?.logoAlignment),
            logoSize: normalizeWorkspaceLogoSize(company?.settings?.workspaceBranding?.logoSize),
            companyLogoUrl: company?.settings?.logo || '',
            hasCompanyLogo: Boolean(company?.settings?.logo),
            requireCameraCapture: Boolean(company?.settings?.profile?.requireCameraCapture)
        });
    } catch (error) {
        console.error('getOwnBrandingSettings error:', error);
        return res.status(500).json({ message: 'Failed to load company branding settings.' });
    }
};

// PUT /api/admin/company-settings/branding
const updateOwnBrandingSettings = async (req, res) => {
    try {
        const displayMode = normalizeWorkspaceLogoMode(req.body?.displayMode);
        const logoAlignment = normalizeWorkspaceLogoAlignment(req.body?.logoAlignment);
        const logoSize = normalizeWorkspaceLogoSize(req.body?.logoSize);
        const requireCameraCapture = Boolean(req.body?.requireCameraCapture);

        const updateFields = {
            'settings.workspaceBranding.displayMode': displayMode,
            'settings.workspaceBranding.logoAlignment': logoAlignment,
            'settings.workspaceBranding.logoSize': logoSize,
            'settings.profile.requireCameraCapture': requireCameraCapture
        };

        if (req.body?.name !== undefined && typeof req.body.name === 'string' && req.body.name.trim()) {
            updateFields.name = req.body.name.trim();
        }
        if (req.body?.contactPerson !== undefined) updateFields.contactPerson = String(req.body.contactPerson).trim();
        if (req.body?.contactPhone !== undefined) updateFields.contactPhone = String(req.body.contactPhone).trim();
        if (req.body?.industry !== undefined) updateFields.industry = String(req.body.industry).trim();
        if (req.body?.country !== undefined) updateFields.country = String(req.body.country).trim();
        if (req.body?.timezone !== undefined) updateFields.timezone = String(req.body.timezone).trim();
        if (req.body?.address !== undefined) {
            updateFields.address = typeof req.body.address === 'string' ? req.body.address.trim() : req.body.address;
        }

        const company = await Company.findByIdAndUpdate(
            req.companyId,
            { $set: updateFields },
            {
                new: true,
                select: 'name subdomain email contactPerson contactPhone industry country timezone address settings.logo settings.workspaceBranding settings.profile'
            }
        ).lean();

        if (!company) {
            return res.status(404).json({ message: 'Company not found' });
        }

        invalidateTenantCache(req.company?.subdomain || company?.subdomain);

        return res.json({
            message: 'Company settings updated successfully.',
            name: company.name || '',
            subdomain: company.subdomain || '',
            email: company.email || '',
            contactPerson: company.contactPerson || '',
            contactPhone: company.contactPhone || '',
            industry: company.industry || '',
            country: company.country || '',
            timezone: company.timezone || 'Asia/Kolkata',
            address: company.address || '',
            displayMode,
            logoAlignment,
            logoSize,
            requireCameraCapture,
            companyLogoUrl: company?.settings?.logo || ''
        });
    } catch (error) {
        console.error('updateOwnBrandingSettings error:', error);
        return res.status(500).json({ message: 'Failed to update company branding settings.' });
    }
};

// POST /api/admin/company-settings/branding/logo
const uploadOwnCompanyLogo = async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ message: 'No file uploaded.' });
        }

        const company = await Company.findById(req.companyId)
            .select('settings.logoPublicId')
            .lean();

        if (!company) {
            return res.status(404).json({ message: 'Company not found' });
        }

        const oldPublicId = company?.settings?.logoPublicId;
        if (oldPublicId) {
            await cloudinary.uploader.destroy(oldPublicId).catch((error) => {
                console.warn('[COMPANY BRANDING] Failed to delete old logo:', error.message);
            });
        }

        const result = await new Promise((resolve, reject) => {
            const stream = cloudinary.uploader.upload_stream(
                {
                    folder: `talentcio/${req.companyId}/workspace-branding`,
                    resource_type: 'image',
                    allowed_formats: ['jpg', 'jpeg', 'png', 'svg', 'webp'],
                    transformation: [{ width: 420, height: 140, crop: 'fit' }]
                },
                (error, uploaded) => (error ? reject(error) : resolve(uploaded))
            );

            stream.end(req.file.buffer);
        });

        await Company.findByIdAndUpdate(req.companyId, {
            $set: {
                'settings.logo': result.secure_url,
                'settings.logoPublicId': result.public_id,
                'settings.workspaceBranding.displayMode': 'company'
            }
        });

        invalidateTenantCache(req.company?.subdomain);

        return res.json({
            message: 'Company logo uploaded successfully.',
            companyLogoUrl: result.secure_url,
            displayMode: 'company'
        });
    } catch (error) {
        console.error('uploadOwnCompanyLogo error:', error);
        return res.status(500).json({ message: 'Failed to upload company logo.' });
    }
};

// DELETE /api/admin/company-settings/branding/logo
const removeOwnCompanyLogo = async (req, res) => {
    try {
        const company = await Company.findById(req.companyId)
            .select('settings.logoPublicId settings.workspaceBranding')
            .lean();

        if (!company) {
            return res.status(404).json({ message: 'Company not found' });
        }

        const publicId = company?.settings?.logoPublicId;
        if (publicId) {
            await cloudinary.uploader.destroy(publicId).catch((error) => {
                console.warn('[COMPANY BRANDING] Failed to delete logo:', error.message);
            });
        }

        const displayMode = normalizeWorkspaceLogoMode(company?.settings?.workspaceBranding?.displayMode);

        await Company.findByIdAndUpdate(req.companyId, {
            $set: {
                'settings.logo': '',
                'settings.logoPublicId': ''
            }
        });

        invalidateTenantCache(req.company?.subdomain);

        return res.json({
            message: 'Company logo removed.',
            companyLogoUrl: '',
            displayMode
        });
    } catch (error) {
        console.error('removeOwnCompanyLogo error:', error);
        return res.status(500).json({ message: 'Failed to remove company logo.' });
    }
};

// PATCH /api/superadmin/companies/:id/status
const toggleCompanyStatus = async (req, res) => {
    try {
        const company = await Company.findById(req.params.id);
        if (!company) return res.status(404).json({ message: 'Company not found' });
        const { status } = req.body;
        company.status = status || (company.status === 'Active' ? 'Suspended' : 'Active');
        await company.save();
        invalidateTenantCache(company.subdomain);
        invalidatePublicCompanyCache();
        await logActivity('COMPANY_STATUS_CHANGED', 'Company', company._id, req.superAdmin, company._id, { status: company.status });
        res.json({ status: company.status, message: `Company ${company.status === 'Active' ? 'enabled' : 'suspended'}` });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// DELETE /api/superadmin/companies/:id
const deleteCompany = async (req, res) => {
    try {
        const company = await Company.findByIdAndDelete(req.params.id);
        if (!company) return res.status(404).json({ message: 'Company not found' });
        invalidateTenantCache(company.subdomain);
        invalidatePublicCompanyCache();
        await logActivity('COMPANY_DELETED', 'Company', company._id, req.superAdmin, null, { name: company.name });
        res.json({ message: 'Company deleted' });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// GET /api/superadmin/companies/:id/analytics
const getCompanyAnalytics = async (req, res) => {
    try {
        const { id } = req.params;
        const company = await Company.findById(id);
        if (!company) return res.status(404).json({ message: 'Company not found' });

        const totalEmployees = await User.countDocuments({ companyId: id, isTotalWorkforce: { $ne: false } });
        const activeUsers = await User.countDocuments({ companyId: id, isActive: true, isTotalWorkforce: { $ne: false } });

        // Employee growth last 12 months
        const now = new Date();
        const months = [];
        for (let i = 11; i >= 0; i--) {
            const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
            months.push({ year: d.getFullYear(), month: d.getMonth() + 1, label: d.toLocaleString('default', { month: 'short' }) });
        }
        const growthData = await Promise.all(months.map(async ({ year, month, label }) => {
            const start = new Date(year, month - 1, 1);
            const end = new Date(year, month, 1);
            const count = await User.countDocuments({ companyId: id, createdAt: { $lt: end } });
            return { month: label, employees: count };
        }));

        const leaveStats = await LeaveRequest.aggregate([
            { $match: { companyId: require('mongoose').Types.ObjectId.createFromHexString(id) } },
            { $group: { _id: '$status', count: { $sum: 1 } } }
        ]);

        res.json({ company, totalEmployees, activeUsers, growthData, leaveStats });
    } catch (err) {
        res.status(500).json({ message: err.message });
    }
};

// GET /api/admin/employment-types
const getCustomEmploymentTypes = async (req, res) => {
    try {
        const company = await Company.findById(req.companyId).select('customEmploymentTypes').lean();
        const customTypes = company?.customEmploymentTypes || [];
        return res.json({ customEmploymentTypes: customTypes });
    } catch (error) {
        console.error('getCustomEmploymentTypes error:', error);
        return res.status(500).json({ message: 'Failed to fetch employment types' });
    }
};

// POST /api/admin/employment-types
const addCustomEmploymentType = async (req, res) => {
    try {
        const { name } = req.body;
        const trimmed = String(name || '').trim();
        if (!trimmed) {
            return res.status(400).json({ message: 'Employment type name is required' });
        }

        const company = await Company.findById(req.companyId);
        if (!company) {
            return res.status(404).json({ message: 'Company not found' });
        }

        if (!company.customEmploymentTypes) {
            company.customEmploymentTypes = [];
        }

        if (!company.customEmploymentTypes.includes(trimmed)) {
            company.customEmploymentTypes.push(trimmed);
            await company.save();
            invalidateTenantCache(company.subdomain);
        }

        return res.json({
            message: 'Employment type added successfully',
            customEmploymentTypes: company.customEmploymentTypes
        });
    } catch (error) {
        console.error('addCustomEmploymentType error:', error);
        return res.status(500).json({ message: 'Failed to add employment type' });
    }
};

// DELETE /api/admin/employment-types/:name
const deleteCustomEmploymentType = async (req, res) => {
    try {
        const typeToDelete = decodeURIComponent(req.params.name).trim();
        const company = await Company.findById(req.companyId);
        if (!company) {
            return res.status(404).json({ message: 'Company not found' });
        }

        if (company.customEmploymentTypes) {
            company.customEmploymentTypes = company.customEmploymentTypes.filter(t => t !== typeToDelete);
            await company.save();
            invalidateTenantCache(company.subdomain);
        }

        return res.json({
            message: 'Employment type deleted successfully',
            customEmploymentTypes: company.customEmploymentTypes || []
        });
    } catch (error) {
        console.error('deleteCustomEmploymentType error:', error);
        return res.status(500).json({ message: 'Failed to delete employment type' });
    }
};

const ADMIN_PASSWORD_CHARSET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789@#$!';

const generateTemporaryAdminPassword = (length = 12) => {
    const bytes = crypto.randomBytes(length);
    let generated = '';
    for (let i = 0; i < length; i++) {
        generated += ADMIN_PASSWORD_CHARSET[bytes[i] % ADMIN_PASSWORD_CHARSET.length];
    }
    return generated;
};

const findTenantAdminRoleIds = async (companyId) => {
    const adminRoles = await Role.find({
        companyId,
        $or: [
            { isSystem: true },
            { name: { $regex: /^(admin|super admin|system admin)$/i } }
        ]
    }).select('_id').lean();

    return adminRoles.map((role) => role._id);
};

// GET /api/superadmin/companies/:id/admins
const getCompanyAdmins = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ message: 'Invalid company ID' });
        }

        const company = await Company.findById(id).select('_id name subdomain').lean();
        if (!company) {
            return res.status(404).json({ message: 'Company not found' });
        }

        const adminRoleIds = await findTenantAdminRoleIds(company._id);
        if (adminRoleIds.length === 0) {
            return res.json({ admins: [] });
        }

        const admins = await User.find({
            companyId: company._id,
            roles: { $in: adminRoleIds }
        })
            .select('firstName lastName email isActive isPasswordResetRequired roles createdAt')
            .populate('roles', 'name isSystem')
            .sort({ createdAt: 1 })
            .lean();

        return res.json({ admins });
    } catch (err) {
        return res.status(500).json({ message: err.message });
    }
};

// POST /api/superadmin/companies/:id/reset-admin-password
const resetCompanyAdminPassword = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ message: 'Invalid company ID' });
        }

        const company = await Company.findById(id).select('_id name subdomain').lean();
        if (!company) {
            return res.status(404).json({ message: 'Company not found' });
        }

        const adminRoleIds = await findTenantAdminRoleIds(company._id);
        if (adminRoleIds.length === 0) {
            return res.status(404).json({ message: 'No admin role found for this company' });
        }

        const { adminUserId, newPassword, requirePasswordReset = false } = req.body || {};
        const userQuery = {
            companyId: company._id,
            roles: { $in: adminRoleIds }
        };

        if (adminUserId) {
            if (!mongoose.Types.ObjectId.isValid(adminUserId)) {
                return res.status(400).json({ message: 'Invalid admin user ID' });
            }
            userQuery._id = adminUserId;
        }

        const adminUser = await User.findOne(userQuery).sort({ createdAt: 1 });
        if (!adminUser) {
            return res.status(404).json({ message: 'Tenant admin user not found for this company' });
        }

        const hasCustomPassword = typeof newPassword === 'string' && newPassword.trim().length > 0;
        if (newPassword !== undefined && typeof newPassword !== 'string') {
            return res.status(400).json({ message: 'Password must be a string' });
        }
        if (hasCustomPassword && newPassword.length < 6) {
            return res.status(400).json({ message: 'Password must be at least 6 characters long' });
        }

        const passwordToSet = hasCustomPassword ? newPassword : generateTemporaryAdminPassword();

        adminUser.password = passwordToSet;
        adminUser.isPasswordResetRequired = Boolean(requirePasswordReset);
        await adminUser.save();
        invalidateAuthUserCache(adminUser._id);

        await logActivity('ADMIN_PASSWORD_RESET', 'User', adminUser._id, req.superAdmin, company._id, {
            email: adminUser.email,
            companyName: company.name,
            subdomain: company.subdomain,
            requirePasswordReset: adminUser.isPasswordResetRequired
        });

        return res.json({
            message: `Password reset successfully for ${adminUser.email}`,
            adminUser: {
                _id: adminUser._id,
                firstName: adminUser.firstName,
                lastName: adminUser.lastName,
                email: adminUser.email,
                isActive: adminUser.isActive,
                isPasswordResetRequired: adminUser.isPasswordResetRequired
            },
            ...(hasCustomPassword ? {} : { tempPassword: passwordToSet })
        });
    } catch (err) {
        return res.status(500).json({ message: err.message });
    }
};

module.exports = {
    getAllCompanies,
    getCompanyById,
    createCompany,
    updateCompany,
    toggleCompanyStatus,
    deleteCompany,
    getCompanyAnalytics,
    getCompanyAdmins,
    resetCompanyAdminPassword,
    getOwnAttendanceSettings,
    updateOwnAttendanceSettings,
    getOwnBrandingSettings,
    updateOwnBrandingSettings,
    uploadOwnCompanyLogo,
    removeOwnCompanyLogo,
    getCustomEmploymentTypes,
    addCustomEmploymentType,
    deleteCustomEmploymentType,
};
