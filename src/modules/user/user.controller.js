const mongoose = require('mongoose');
const User = require('./user.model');
const Role = require('./role.model');
const { HiringRequest } = require('../talent-acquisition/model/hiringRequest.model');
const Candidate = require('../talent-acquisition/model/candidate.model');
const Company = require('../company/company.model');
const Permission = require('./permission.model');
const EmployeeProfile = require('../dossier/employeeProfile.model');
const Department = require('../organization/models/department.model');
const Designation = require('../organization/models/designation.model');
const { normalizeEnabledModules } = require('../company/enabledModules');
const { checkDossierCompleteness } = require('../dossier/dossierCompleteness');
const { dispatchEmployeeWebhook } = require('../payroll/payrollIntegration.service');
const { buildMasterSalaryStructure, buildPayrollSnapshot, processCalculatedSalary } = require('../payroll/payrollMath');
const PayrollConfig = require('../payroll/payrollConfig.model');
const emailService = require('../../services/emailService');
const { resolveRolesWithInheritance, getAllPermissions } = require('../../utils/permissionResolver');
const { invalidateAuthUserCache } = require('../../common/middleware/authMiddleware');
const { generateNextEmployeeCode } = require('./employeeCodeGenerator');

const checkedLivePhotoUsers = new Set();

const getRoleName = (role) => (typeof role === 'string' ? role : role?.name);

const isPrimaryCompanyAdmin = ({ user, companyEmail, oldestSystemUserId }) => {
    const normalizedCompanyEmail = String(companyEmail || '').trim().toLowerCase();
    const normalizedUserEmail = String(user?.email || '').trim().toLowerCase();
    const roleNames = Array.isArray(user?.roles) ? user.roles.map(getRoleName).filter(Boolean) : [];
    const isAdminUser = roleNames.includes('Admin') || roleNames.includes('System Admin');
    const userId = user?._id ? String(user._id) : '';
    const normalizedOldestSystemUserId = oldestSystemUserId ? String(oldestSystemUserId) : '';
    const isMatchByEmail = Boolean(normalizedCompanyEmail && normalizedUserEmail === normalizedCompanyEmail && isAdminUser);
    const isMatchByOldestSystemUser = Boolean(normalizedOldestSystemUserId && userId === normalizedOldestSystemUserId && isAdminUser);

    return isMatchByEmail || isMatchByOldestSystemUser;
};

const PRIMARY_ADMIN_CACHE_TTL_MS = 60 * 1000;
const primaryAdminCache = new Map();

const getPrimaryAdminProtectionContext = async (companyId, companyEmailHint = null) => {
    const cacheKey = String(companyId || '');
    const cached = primaryAdminCache.get(cacheKey);
    if (cached && (Date.now() - cached.cachedAt) < PRIMARY_ADMIN_CACHE_TTL_MS) {
        return cached.value;
    }

    const systemRoles = await Role.find({ companyId, isSystem: true }).select('_id').lean();
    const systemRoleIds = systemRoles.map((role) => role._id);

    const [company, oldestSystemUser] = await Promise.all([
        companyEmailHint !== null && companyEmailHint !== undefined
            ? Promise.resolve({ email: companyEmailHint })
            : Company.findById(companyId).select('email').lean(),
        systemRoleIds.length > 0
            ? User.findOne({ companyId, roles: { $in: systemRoleIds } }, null, { includeDeleted: true })
                .sort({ createdAt: 1 })
                .select('_id')
                .lean()
            : Promise.resolve(null)
    ]);

    const value = {
        companyEmail: company?.email || '',
        oldestSystemUserId: oldestSystemUser?._id || null
    };

    if (primaryAdminCache.size > 500) {
        primaryAdminCache.clear();
    }
    primaryAdminCache.set(cacheKey, { value, cachedAt: Date.now() });

    return value;
};

const attachPrimaryAdminFlags = async (users, companyId, companyEmailHint = null) => {
    if (!Array.isArray(users) || users.length === 0) {
        return users || [];
    }

    const protectionContext = await getPrimaryAdminProtectionContext(companyId, companyEmailHint);

    return users.map((user) => ({
        ...user,
        isProtectedPrimaryAdmin: isPrimaryCompanyAdmin({
            user,
            ...protectionContext
        })
    }));
};

const isProtectedPrimaryAdminUser = async (user, companyId) => {
    if (!user) return false;
    const protectionContext = await getPrimaryAdminProtectionContext(companyId);
    return isPrimaryCompanyAdmin({
        user,
        ...protectionContext
    });
};

const hasDirectTAPermission = (permissions = []) => (
    Array.isArray(permissions)
    && permissions.some((permission) => permission === '*' || String(permission || '').startsWith('ta.'))
);

const normalizeWorkLocation = (value) => {
    if (typeof value !== 'string') {
        return '';
    }

    return value.trim();
};

const USER_LIST_SELECT = 'firstName lastName email roles reportingManagers employeeProfile department departmentRef designationRef workLocation employmentType employeeCode joiningDate isActive isInterviewer isPulledByCalledBy isDeleted profilePicture createdAt updatedAt attendanceMode attendanceShiftCode isTotalWorkforce nonWorkforceType';
const USER_MINIMAL_SELECT = 'firstName lastName email roles reportingManagers department departmentRef designationRef workLocation employmentType employeeCode isActive profilePicture attendanceMode attendanceShiftCode isInterviewer isPulledByCalledBy isTotalWorkforce nonWorkforceType';

const buildUsersListQuery = (companyId, includeDeleted = false, extraFilters = {}, { minimal = false } = {}) => {
    const query = User.find(
        { companyId, ...extraFilters },
        null,
        includeDeleted ? { includeDeleted: true } : undefined
    ).select(minimal ? USER_MINIMAL_SELECT : USER_LIST_SELECT);

    if (minimal) {
        return query
            .populate('roles', 'name isSystem')
            .populate('departmentRef', 'name code')
            .populate('designationRef', 'title level')
            .populate('reportingManagers', 'firstName lastName email');
    }

    return query
        .populate({
            path: 'roles',
            select: 'name isSystem permissions',
            populate: { path: 'permissions', select: 'key' }
        })
        .populate('departmentRef', 'name code')
        .populate('designationRef', 'title level')
        .populate('reportingManagers', 'firstName lastName email')
        .populate('employeeProfile', 'hris');
};

const handleUserError = (error, res, fallbackMessage = 'Server Error') => {
    console.error(error);
    if (error?.code === 11000) {
        if (error.keyPattern?.employeeCode || (error.keyValue && 'employeeCode' in error.keyValue)) {
            const codeVal = error.keyValue?.employeeCode;
            return res.status(400).json({
                message: codeVal
                    ? `Employee code "${codeVal}" is already in use.`
                    : 'A user with this Employee Code already exists.'
            });
        }
        if (error.keyPattern?.email || (error.keyValue && 'email' in error.keyValue)) {
            return res.status(400).json({
                message: `User with email "${error.keyValue?.email || ''}" already exists.`
            });
        }
        return res.status(400).json({ message: 'Duplicate record already exists.' });
    }
    if (error?.name === 'ValidationError') {
        const firstMessage = Object.values(error.errors || {})[0]?.message || error.message;
        return res.status(400).json({ message: firstMessage || 'Validation failed.' });
    }
    return res.status(500).json({ message: fallbackMessage });
};

// @desc    Get All Users
// @route   GET /api/users
// @access  Private (Admin) 
const getUsers = async (req, res) => {
    try {
        const includeDeleted = req.query.includeDeleted === 'true';
        const activeFilter = req.query.active === 'true'
            ? { isActive: true }
            : req.query.active === 'false'
                ? { isActive: false }
                : {};
        const minimal = req.query.minimal === 'true';
        const parsedPage = Number.parseInt(req.query.page, 10);
        const parsedLimit = Number.parseInt(req.query.limit, 10);
        const hasPagination = Number.isFinite(parsedPage) || Number.isFinite(parsedLimit);

        if (!hasPagination) {
            const users = await buildUsersListQuery(req.companyId, includeDeleted, activeFilter, { minimal }).lean();
            if (minimal) {
                return res.json(users);
            }
            const usersWithFlags = await attachPrimaryAdminFlags(users, req.companyId, req.company?.email);
            return res.json(usersWithFlags);
        }

        const page = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1;
        const limit = Number.isFinite(parsedLimit) && parsedLimit > 0
            ? Math.min(parsedLimit, 100)
            : 15;
        const skip = (page - 1) * limit;

        const totalQuery = User.countDocuments({ companyId: req.companyId, ...activeFilter });
        if (includeDeleted) {
            totalQuery.setOptions({ includeDeleted: true });
        }

        const [users, total] = await Promise.all([
            buildUsersListQuery(req.companyId, includeDeleted, activeFilter, { minimal })
                .sort({ joiningDate: -1, createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            totalQuery
        ]);

        const usersWithFlags = minimal
            ? users
            : await attachPrimaryAdminFlags(users, req.companyId, req.company?.email);

        return res.json({
            users: usersWithFlags,
            total,
            page,
            limit,
            totalPages: Math.max(Math.ceil(total / limit), 1),
            hasNextPage: skip + usersWithFlags.length < total,
            hasPreviousPage: page > 1
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Server Error' });
    }
};

// @desc    Create User (Admin)
// @route   POST /api/users
// @access  Private (Admin)
const createUser = async (req, res) => {
    const {
        firstName,
        lastName,
        email,
        password,
        roleId,
        department,
        departmentRef,
        designation,
        designationRef,
        workLocation,
        employmentType,
        employeeCode,
        joiningDate,
        directReports,
        reportingManagers,
        managerId,
        primaryManagerId,
        attendanceMode,
        attendanceShiftCode,
        isTotalWorkforce,
        nonWorkforceType,
        salary
    } = req.body;

    try {
        const normalizedEmail = String(email || '').trim().toLowerCase();
        // Check if an active/inactive (non-deleted) user already exists
        const userExists = await User.findOne({ email: normalizedEmail, companyId: req.companyId });
        if (userExists) {
            return res.status(400).json({ message: 'User already exists' });
        }

        // Validate Email Domain
        const company = await Company.findById(req.companyId).populate('planId');
        if (company && company.allowedDomains && company.allowedDomains.length > 0) {
            const userEmailDomain = email.split('@')[1];
            if (!company.allowedDomains.includes(userEmailDomain)) {
                return res.status(400).json({ message: `Access Denied: Email domain '@${userEmailDomain}' is not allowed for this company. Allowed domains: ${company.allowedDomains.join(', ')}` });
            }
        }

        // Plan Enforcement: Check maxUsers
        if (company?.planId) {
            const activeUserCount = await User.countDocuments({ companyId: req.companyId, isActive: true });
            if (activeUserCount >= company.planId.maxUsers) {
                return res.status(403).json({
                    message: `User limit reached (${company.planId.maxUsers}). Please upgrade your plan to add more users.`
                });
            }
        }

        // Validate Role
        const role = await Role.findOne({ _id: roleId, companyId: req.companyId });
        if (!role) {
            return res.status(400).json({ message: 'Invalid Role' });
        }

        // Resolve Department
        let resolvedDepartmentRef = departmentRef && mongoose.Types.ObjectId.isValid(departmentRef) ? departmentRef : null;
        let resolvedDepartmentName = department ? String(department).trim() : '';

        if (resolvedDepartmentRef) {
            const deptDoc = await Department.findOne({ _id: resolvedDepartmentRef, companyId: req.companyId, isDeleted: { $ne: true } });
            if (deptDoc) {
                resolvedDepartmentName = deptDoc.name;
            }
        } else if (resolvedDepartmentName) {
            const deptDoc = await Department.findOne({ name: { $regex: `^${resolvedDepartmentName}$`, $options: 'i' }, companyId: req.companyId, isDeleted: { $ne: true } });
            if (deptDoc) {
                resolvedDepartmentRef = deptDoc._id;
            }
        }

        // Resolve Designation
        let resolvedDesignationRef = designationRef && mongoose.Types.ObjectId.isValid(designationRef) ? designationRef : null;
        let resolvedDesignationTitle = designation ? String(designation).trim() : '';

        if (resolvedDesignationRef) {
            const desigDoc = await Designation.findOne({ _id: resolvedDesignationRef, companyId: req.companyId, isDeleted: { $ne: true } });
            if (desigDoc) {
                resolvedDesignationTitle = desigDoc.title;
            }
        } else if (resolvedDesignationTitle) {
            const desigDoc = await Designation.findOne({ title: { $regex: `^${resolvedDesignationTitle}$`, $options: 'i' }, companyId: req.companyId, isDeleted: { $ne: true } });
            if (desigDoc) {
                resolvedDesignationRef = desigDoc._id;
            }
        }

        // Resolve Primary Reporting Manager
        let finalReportingManagers = [];
        const directManager = managerId || primaryManagerId;
        if (directManager && mongoose.Types.ObjectId.isValid(directManager)) {
            finalReportingManagers = [directManager];
        } else if (Array.isArray(reportingManagers)) {
            finalReportingManagers = reportingManagers.filter(id => mongoose.Types.ObjectId.isValid(id));
        }

        const normalizedEmployeeCode = typeof employeeCode === 'string' && employeeCode.trim() !== ''
            ? employeeCode.trim()
            : await generateNextEmployeeCode(req.companyId);

        const resolvedIsTotalWorkforce = isTotalWorkforce !== false;
        const resolvedNonWorkforceType = !resolvedIsTotalWorkforce && ['Internal', 'Vendor'].includes(nonWorkforceType)
            ? nonWorkforceType
            : null;

        const user = await User.create({
            companyId: req.companyId,
            firstName,
            lastName,
            email,
            password,
            roles: [roleId],
            department: resolvedDepartmentName,
            departmentRef: resolvedDepartmentRef,
            designationRef: resolvedDesignationRef,
            workLocation: normalizeWorkLocation(workLocation),
            employmentType,
            employeeCode: normalizedEmployeeCode,
            joiningDate,
            reportingManagers: finalReportingManagers,
            attendanceMode: attendanceMode || 'clock_in_out',
            attendanceShiftCode: attendanceShiftCode || 'general',
            isTotalWorkforce: resolvedIsTotalWorkforce,
            nonWorkforceType: resolvedNonWorkforceType,
        });

        // Handle Direct Reports
        if (directReports && Array.isArray(directReports) && directReports.length > 0) {
            await User.updateMany(
                { _id: { $in: directReports } },
                { $addToSet: { reportingManagers: user._id } }
            );
        }

        if (user) {
            // Fetch company payroll config to run the calculator
            const config = await PayrollConfig.findOne({ companyId: req.companyId }) || new PayrollConfig({ companyId: req.companyId });
            
            const calculatedSalary = { ...(salary || {}) };
            let annualCTC = parseFloat(String(calculatedSalary.annualCTC || '').replace(/[^0-9.]/g, '')) || 0;
            let monthlyCTC = parseFloat(String(calculatedSalary.monthlyCTC || '').replace(/[^0-9.]/g, '')) || 0;
            if (annualCTC > 0) {
                monthlyCTC = Math.round(annualCTC / 12);
            } else if (monthlyCTC > 0) {
                annualCTC = monthlyCTC * 12;
            }

            processCalculatedSalary(calculatedSalary, config, annualCTC, monthlyCTC); 

            const profile = new EmployeeProfile({
                user: user._id,
                companyId: req.companyId,
                personal: {
                    firstName,
                    lastName: lastName || '',
                    fullName: `${firstName} ${lastName || ''}`.trim(),
                    joiningDate: joiningDate || new Date()
                },
                contact: {
                    workEmail: email
                },
                employment: {
                    designation: resolvedDesignationTitle || '',
                    designationRef: resolvedDesignationRef || null,
                    department: resolvedDepartmentName || '',
                    departmentRef: resolvedDepartmentRef || null,
                    reportingManager: finalReportingManagers[0] || null,
                    joiningDate: joiningDate || new Date(),
                    status: 'Active',
                    workLocation: user.workLocation || '',
                    employmentType: employmentType || 'Full Time'
                },
                compensation: {
                    ctc: calculatedSalary.annualCTC ? parseFloat(calculatedSalary.annualCTC) / 12 : null,
                    salaryBreakup: calculatedSalary || {},
                    bankDetails: {
                        accountNumber: '',
                        ifscCode: '',
                        bankName: '',
                        accountHolderName: `${firstName} ${lastName || ''}`.trim(),
                        branchAddress: ''
                    }
                }
            });

            await profile.save();

            user.employeeProfile = profile._id;
            await user.save();

            void dispatchEmployeeWebhook({
                companyId: req.companyId,
                company: req.company,
                userId: user._id,
                event: 'employee.created'
            }).catch((webhookError) => {
                console.error('[PayrollWebhook] createUser failed:', webhookError.message);
            });

            res.status(201).json({
                _id: user._id,
                firstName: user.firstName,
                email: user.email,
                employeeCode: user.employeeCode,
                role: role.name
            });
        } else {
            res.status(400).json({ message: 'Invalid user data' });
        }
    } catch (error) {
        return handleUserError(error, res);
    }
};

// @desc    Update User Role
// @route   PUT /api/users/:id/role
// @access  Private (Admin)
const updateUserRole = async (req, res) => {
    const { roleId } = req.body;
    try {
        if (!roleId || !mongoose.Types.ObjectId.isValid(roleId)) {
            return res.status(400).json({ message: 'Valid roleId is required' });
        }

        const role = await Role.findOne({ _id: roleId, companyId: req.companyId });
        if (!role) {
            return res.status(400).json({ message: 'Invalid role for this company' });
        }

        const user = await User.findOne({ _id: req.params.id, companyId: req.companyId });

        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        // Prevent modification of Protected Primary Admin role
        if (await isProtectedPrimaryAdminUser(user, req.companyId)) {
            return res.status(403).json({ message: 'The primary admin role cannot be modified.' });
        }

        // Prevent self-role elevation by non-admin users
        const isSelf = String(user._id) === String(req.user._id);
        const callerIsAdmin = (req.user?.roles || []).some((r) => {
            const rName = typeof r === 'string' ? r : r?.name;
            return r?.isSystem || ['Admin', 'System Admin', 'Super Admin'].includes(rName);
        }) || (req.user?.permissions || []).includes('*') || (req.user?.permissions || []).includes('admin');

        if (isSelf && !callerIsAdmin) {
            return res.status(403).json({ message: 'Cannot elevate your own role.' });
        }

        user.roles = [roleId];
        user.tokenVersion = (user.tokenVersion || 0) + 1;
        await user.save();

        invalidateAuthUserCache(user._id);

        res.json({ message: 'User role updated' });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Server Error' });
    }
};

// @desc    Update User Details
// @route   PUT /api/users/:id
// @access  Private (Admin)
const updateUser = async (req, res) => {
    const {
        firstName,
        lastName,
        email,
        password,
        roleId,
        department,
        departmentRef,
        designation,
        designationRef,
        workLocation,
        employmentType,
        employeeCode,
        joiningDate,
        directReports,
        reportingManagers,
        managerId,
        primaryManagerId,
        attendanceMode,
        attendanceShiftCode,
        isTotalWorkforce,
        nonWorkforceType,
        salary
    } = req.body;
    console.log('Update User Body:', req.body); // DEBUG LOG
    try {
        const user = await User.findOne({ _id: req.params.id, companyId: req.companyId });

        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        // Validate Email Domain if email is being updated
        if (email && email !== user.email) {
            const company = await Company.findById(req.companyId);
            if (company && company.allowedDomains && company.allowedDomains.length > 0) {
                const userEmailDomain = email.split('@')[1];
                if (!company.allowedDomains.includes(userEmailDomain)) {
                    return res.status(400).json({ message: `Access Denied: Email domain '@${userEmailDomain}' is not allowed for this company. Allowed domains: ${company.allowedDomains.join(', ')}` });
                }
            }
        }

        user.firstName = firstName || user.firstName;
        user.lastName = lastName !== undefined ? lastName : user.lastName;
        user.email = email || user.email;
        if (password) user.password = password;

        // Resolve and update Department
        if (departmentRef !== undefined) {
            if (departmentRef && mongoose.Types.ObjectId.isValid(departmentRef)) {
                const deptDoc = await Department.findOne({ _id: departmentRef, companyId: req.companyId, isDeleted: { $ne: true } });
                user.departmentRef = deptDoc ? deptDoc._id : departmentRef;
                if (deptDoc) user.department = deptDoc.name;
            } else if (!departmentRef) {
                user.departmentRef = null;
            }
        }
        if (department !== undefined) {
            user.department = department;
            if (!user.departmentRef && department) {
                const deptDoc = await Department.findOne({ name: { $regex: `^${String(department).trim()}$`, $options: 'i' }, companyId: req.companyId, isDeleted: { $ne: true } });
                if (deptDoc) user.departmentRef = deptDoc._id;
            }
        }

        // Resolve and update Designation
        if (designationRef !== undefined) {
            if (designationRef && mongoose.Types.ObjectId.isValid(designationRef)) {
                user.designationRef = designationRef;
            } else if (!designationRef) {
                user.designationRef = null;
            }
        }

        // Resolve and update Primary Reporting Manager
        const directManagerRaw = managerId !== undefined ? managerId : primaryManagerId;
        const directManager = (directManagerRaw && typeof directManagerRaw === 'object' && directManagerRaw._id)
            ? String(directManagerRaw._id)
            : directManagerRaw;
        if (directManager !== undefined) {
            if (directManager && mongoose.Types.ObjectId.isValid(directManager)) {
                user.reportingManagers = [directManager];
            } else if (!directManager) {
                user.reportingManagers = [];
            }
        } else if (Array.isArray(reportingManagers)) {
            user.reportingManagers = reportingManagers
                .map(m => (m && typeof m === 'object' && m._id ? m._id : m))
                .filter(id => id && mongoose.Types.ObjectId.isValid(id));
        }

        if (Object.prototype.hasOwnProperty.call(req.body, 'workLocation')) {
            user.workLocation = normalizeWorkLocation(workLocation);
        }
        user.employmentType = employmentType || user.employmentType;
        if (Object.prototype.hasOwnProperty.call(req.body, 'employeeCode')) {
            user.employeeCode = typeof employeeCode === 'string' && employeeCode.trim() !== ''
                ? employeeCode.trim()
                : undefined;
        }
        user.attendanceMode = attendanceMode || user.attendanceMode;
        user.attendanceShiftCode = attendanceShiftCode || user.attendanceShiftCode;
        if (Object.prototype.hasOwnProperty.call(req.body, 'isTotalWorkforce')) {
            user.isTotalWorkforce = isTotalWorkforce !== false;
            if (user.isTotalWorkforce) {
                user.nonWorkforceType = null;
            }
        }
        if (Object.prototype.hasOwnProperty.call(req.body, 'nonWorkforceType')) {
            user.nonWorkforceType = user.isTotalWorkforce === false && ['Internal', 'Vendor'].includes(nonWorkforceType)
                ? nonWorkforceType
                : null;
        }
        if (joiningDate) user.joiningDate = joiningDate;
        if (Object.prototype.hasOwnProperty.call(req.body, 'flexWeeklyOffCount')) {
            user.flexWeeklyOffCount = req.body.flexWeeklyOffCount !== null && req.body.flexWeeklyOffCount !== '' && req.body.flexWeeklyOffCount !== undefined
                ? Number(req.body.flexWeeklyOffCount)
                : null;
        }

        if (roleId) {
            // Only update role if it's different and valid
            const currentRoleId = user.roles && user.roles.length > 0 ? user.roles[0].toString() : null;
            if (currentRoleId !== String(roleId)) {
                if (await isProtectedPrimaryAdminUser(user, req.companyId)) {
                    return res.status(403).json({ message: 'The primary admin role cannot be modified.' });
                }

                const role = await Role.findOne({ _id: roleId, companyId: req.companyId });
                if (!role) {
                    return res.status(400).json({ message: 'Invalid role for this company.' });
                }

                const isSelf = String(user._id) === String(req.user._id);
                const callerIsAdmin = (req.user?.roles || []).some((r) => {
                    const rName = typeof r === 'string' ? r : r?.name;
                    return r?.isSystem || ['Admin', 'System Admin', 'Super Admin'].includes(rName);
                }) || (req.user?.permissions || []).includes('*') || (req.user?.permissions || []).includes('admin');

                if (isSelf && !callerIsAdmin) {
                    return res.status(403).json({ message: 'Cannot elevate your own role.' });
                }

                user.roles = [roleId];
                user.tokenVersion = (user.tokenVersion || 0) + 1;
            }
        }

        await user.save();
        invalidateAuthUserCache(user._id);

        // Sync to EmployeeProfile & Salary Details
        try {
            let desigTitle = designation || '';
            if (user.designationRef) {
                const dDoc = await Designation.findById(user.designationRef).select('title');
                if (dDoc) desigTitle = dDoc.title;
            }

            const profileSetFields = {
                'personal.firstName': user.firstName,
                'personal.lastName': user.lastName || '',
                'personal.fullName': `${user.firstName} ${user.lastName || ''}`.trim(),
                'personal.joiningDate': user.joiningDate,
                'contact.workEmail': user.email,
                'employment.department': user.department || '',
                'employment.departmentRef': user.departmentRef || null,
                'employment.designation': desigTitle || '',
                'employment.designationRef': user.designationRef || null,
                'employment.reportingManager': user.reportingManagers?.[0] || null,
                'employment.workLocation': user.workLocation || '',
                'employment.employmentType': user.employmentType || 'Full Time',
                'employment.joiningDate': user.joiningDate
            };

            let profile = await EmployeeProfile.findOne({ user: user._id, companyId: req.companyId });

            if (salary) {
                const config = await PayrollConfig.findOne({ companyId: req.companyId }) || new PayrollConfig({ companyId: req.companyId });
                
                const calculatedSalary = { ...salary };
                let annualCTC = parseFloat(String(calculatedSalary.annualCTC || '').replace(/[^0-9.]/g, '')) || 0;
                let monthlyCTC = parseFloat(String(calculatedSalary.monthlyCTC || '').replace(/[^0-9.]/g, '')) || 0;
                if (annualCTC > 0) {
                    monthlyCTC = Math.round(annualCTC / 12);
                } else if (monthlyCTC > 0) {
                    annualCTC = monthlyCTC * 12;
                }

                processCalculatedSalary(calculatedSalary, config, annualCTC, monthlyCTC);

                const newCTC = calculatedSalary.annualCTC ? parseFloat(calculatedSalary.annualCTC) / 12 : null;
                profileSetFields['compensation.ctc'] = newCTC;
                profileSetFields['compensation.payType'] = calculatedSalary.payType || 'salaried';

                const existingBreakup = profile?.compensation?.salaryBreakup instanceof Map
                    ? Object.fromEntries(profile.compensation.salaryBreakup)
                    : (profile?.compensation?.salaryBreakup && typeof profile.compensation.salaryBreakup === 'object'
                        ? profile.compensation.salaryBreakup
                        : {});
                const newBreakup = { ...existingBreakup, ...calculatedSalary };
                profileSetFields['compensation.salaryBreakup'] = newBreakup;
            }

            if (profile) {
                await EmployeeProfile.updateOne(
                    { _id: profile._id },
                    { $set: profileSetFields }
                );
            } else {
                profile = await EmployeeProfile.create({
                    user: user._id,
                    companyId: req.companyId,
                    personal: {
                        firstName: user.firstName,
                        lastName: user.lastName || '',
                        fullName: `${user.firstName} ${user.lastName || ''}`.trim(),
                        joiningDate: user.joiningDate || new Date()
                    },
                    contact: {
                        workEmail: user.email
                    },
                    employment: {
                        designation: desigTitle || '',
                        designationRef: user.designationRef || null,
                        department: user.department || '',
                        departmentRef: user.departmentRef || null,
                        reportingManager: user.reportingManagers?.[0] || null,
                        joiningDate: user.joiningDate || new Date(),
                        status: 'Active',
                        workLocation: user.workLocation || '',
                        employmentType: user.employmentType || 'Full Time'
                    },
                    compensation: {
                        ctc: profileSetFields['compensation.ctc'] || null,
                        payType: profileSetFields['compensation.payType'] || 'salaried',
                        salaryBreakup: profileSetFields['compensation.salaryBreakup'] || {}
                    }
                });
            }

            if (!user.employeeProfile && profile?._id) {
                user.employeeProfile = profile._id;
                await User.updateOne({ _id: user._id }, { $set: { employeeProfile: profile._id } });
            }
        } catch (profileSyncErr) {
            console.error('Error syncing User updates to EmployeeProfile:', profileSyncErr);
        }

        // Handle Direct Reports (Assign subordinates)
        if (directReports && Array.isArray(directReports)) {
            const validDirectReportIds = directReports
                .map(r => (typeof r === 'object' && r?._id ? r._id : r))
                .filter(id => id && mongoose.Types.ObjectId.isValid(id))
                .map(id => new mongoose.Types.ObjectId(id));

            // 1. Remove this user from reportingManagers of users who are NO LONGER direct reports
            await User.updateMany(
                { companyId: req.companyId, reportingManagers: user._id, _id: { $nin: validDirectReportIds } },
                { $pull: { reportingManagers: user._id } }
            );

            // 2. Add this user to reportingManagers of users who ARE direct reports
            if (validDirectReportIds.length > 0) {
                await User.updateMany(
                    { companyId: req.companyId, _id: { $in: validDirectReportIds } },
                    { $addToSet: { reportingManagers: user._id } }
                );
            }
        }

        void dispatchEmployeeWebhook({
            companyId: req.companyId,
            company: req.company,
            userId: user._id,
            event: 'employee.updated'
        }).catch((webhookError) => {
            console.error('[PayrollWebhook] updateUser failed:', webhookError.message);
        });

        res.json({ message: 'User updated successfully', user });
    } catch (error) {
        return handleUserError(error, res);
    }
};

const getMyTeam = async (req, res) => {
    try {
        const team = await User.find({ reportingManagers: req.user._id, companyId: req.companyId })
            .select('firstName lastName email roles reportingManagers employeeProfile department workLocation employmentType employeeCode joiningDate isActive profilePicture createdAt updatedAt attendanceMode attendanceShiftCode isTotalWorkforce nonWorkforceType')
            .populate('roles', 'name')
            .populate('reportingManagers', 'firstName lastName email')
            .populate('employeeProfile', 'hris')
            .lean();
        res.json(team);
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Server Error' });
    }
};

const getMyself = async (req, res) => {
    try {
        const effectiveCompanyId = req.companyId || req.user?.companyId;
        const roles = req.user.roles || [];
        const roleNames = roles.map(role => role.name);
        let permissions = [...new Set(req.user.permissions || [])];
        let hasAllPermissions = permissions.includes('*');
        const hasTAAccessByPermission = hasDirectTAPermission(permissions);
        const hasTAAnalyticsAccessByPermission = hasAllPermissions
            || permissions.includes('ta.manage')
            || permissions.includes('ta.analytics.global')
            || permissions.includes('ta.analytics.assigned');

        // Resolve reporting managers query cleanly — avoid redundant findById(self) populate
        const userReportingManagerIds = Array.isArray(req.user.reportingManagers)
            ? req.user.reportingManagers.filter(Boolean)
            : [];

        const reportingManagersPromise = userReportingManagerIds.length > 0
            ? User.find({ _id: { $in: userReportingManagerIds } })
                .select('firstName lastName email')
                .lean()
                .then(managers => ({ reportingManagers: managers }))
            : Promise.resolve({ reportingManagers: [] });

        // Skip expensive HiringRequest queries if permissions already grant access
        const taCountPromise = hasTAAccessByPermission
            ? Promise.resolve(0)
            : HiringRequest.countDocuments({
                companyId: effectiveCompanyId,
                $or: [
                    { createdBy: req.user._id },
                    { 'ownership.hiringManager': req.user._id },
                    { assignedUsers: req.user._id },
                    { 'ownership.interviewPanel': req.user._id },
                    ...(getAssignedClientNames(req.user).length > 0 ? [{ client: { $in: getAssignedClientNames(req.user) } }] : [])
                ]
            });

        const analyticsViewerCountPromise = hasTAAnalyticsAccessByPermission
            ? Promise.resolve(0)
            : HiringRequest.countDocuments({
                companyId: effectiveCompanyId,
                analyticsViewers: req.user._id
            });

        const interviewCountPromise = hasTAAccessByPermission
            ? Promise.resolve(0)
            : Candidate.countDocuments({
                'interviewRounds.assignedTo': req.user._id,
                companyId: effectiveCompanyId
            });

        const [
            subordinates,
            taCount,
            reportingManagers,
            company,
            analyticsViewerCount,
            dossierProfile,
            interviewCount
        ] = await Promise.all([
            User.find({ reportingManagers: req.user._id, companyId: effectiveCompanyId })
                .select('firstName lastName email department')
                .lean(),
            taCountPromise,
            reportingManagersPromise,
            req.company
                ? Promise.resolve(req.company)
                : Company.findById(effectiveCompanyId)
                    .select('name subdomain email timezone status enabledModules settings logo themeColor planId address contactPerson')
                    .lean(),
            analyticsViewerCountPromise,
            EmployeeProfile.findOne({ user: req.user._id })
                .select('personal contact employment hris documentSubmissionStatus documents.title documents.isDeleted documents.verificationStatus pendingUpdates +identity.aadhaarNumber +identity.panNumber')
                .lean(),
            interviewCountPromise
        ]);

        const directReportsCount = subordinates.length;

        if (hasAllPermissions) {
            const allPermissions = await getAllPermissions();
            const enabledModules = company?.enabledModules || [];
            const { filterPermissionsByEnabledModules } = require('../company/enabledModules');
            const filteredAll = filterPermissionsByEnabledModules(allPermissions, enabledModules);
            permissions = [...new Set([...permissions, ...filteredAll.map(p => p.key)])];
        } else {
            const allPermissions = await getAllPermissions();
            const totalPerms = allPermissions.filter(p => p.key !== '*').length;
            if (totalPerms > 0 && permissions.length >= totalPerms) {
                hasAllPermissions = true;
            }
        }

        const isInterviewer = !hasTAAccessByPermission && taCount === 0 && interviewCount > 0;

        const normalizedCompany = company
            ? {
                ...(company.toObject ? company.toObject() : company),
                enabledModules: normalizeEnabledModules(company.enabledModules || [])
            }
            : company;

        const dossierStatus = checkDossierCompleteness(dossierProfile || {});

        const userIdStr = String(req.user._id || '');
        if (!req.user.profilePicture && !checkedLivePhotoUsers.has(userIdStr)) {
            try {
                const OnboardingEmployee = require('../onboarding/model/onboardingEmployee.model');
                const obEmp = await OnboardingEmployee.findOne({
                    transferredToUserId: req.user._id,
                    companyId: effectiveCompanyId
                }).select('documents').lean();

                if (obEmp && Array.isArray(obEmp.documents)) {
                    const photoDoc = obEmp.documents.find(
                        doc => (doc.type === 'live_photo' || doc.requireLivePhoto) && doc.url
                    ) || obEmp.documents.find(
                        doc => doc.type === 'passport_photo' && doc.url
                    );

                    if (photoDoc && photoDoc.url) {
                        const meta = photoDoc.livePhotoMetadata || {};
                        const lat = (meta.latitude !== undefined && meta.latitude !== null && meta.latitude !== '') ? Number(meta.latitude) : null;
                        const lng = (meta.longitude !== undefined && meta.longitude !== null && meta.longitude !== '') ? Number(meta.longitude) : null;
                        const capturedDate = meta.capturedAt ? new Date(meta.capturedAt) : (photoDoc.uploadedAt || new Date());
                        const profilePictureMetadata = {
                            latitude: (lat !== null && !isNaN(lat)) ? lat : null,
                            longitude: (lng !== null && !isNaN(lng)) ? lng : null,
                            timestamp: isNaN(capturedDate.getTime()) ? new Date() : capturedDate,
                            address: String(meta.address || '').trim()
                        };

                        req.user.profilePicture = photoDoc.url;
                        req.user.profilePictureMetadata = profilePictureMetadata;
                        await User.findByIdAndUpdate(req.user._id, {
                            profilePicture: photoDoc.url,
                            profilePictureMetadata: profilePictureMetadata
                        });
                    }
                }
                checkedLivePhotoUsers.add(userIdStr);
            } catch (syncErr) {
                console.error('[getMyself] Live photo sync error:', syncErr.message);
            }
        }

        res.json({
            // Core identity
            _id: req.user._id,
            firstName: req.user.firstName,
            lastName: req.user.lastName,
            email: req.user.email,
            profilePicture: req.user.profilePicture,
            profilePictureMetadata: req.user.profilePictureMetadata,
            employeeCode: req.user.employeeCode,
            department: req.user.department,
            workLocation: req.user.workLocation,
            employmentType: req.user.employmentType,
            attendanceMode: req.user.attendanceMode || 'clock_in_out',
            attendanceShiftCode: req.user.attendanceShiftCode || 'general',
            joiningDate: req.user.joiningDate,
            isActive: req.user.isActive,
            createdAt: req.user.createdAt,
            updatedAt: req.user.updatedAt,
            reportingManagers: reportingManagers?.reportingManagers || [],
            // Auth & access control
            roles: roleNames,
            roleNames,
            permissions,
            hasAllPermissions,
            directReports: subordinates,
            directReportsCount,
            isTAParticipant: hasTAAccessByPermission || taCount > 0 || isInterviewer,
            isTAAnalyticsViewer: analyticsViewerCount > 0 || permissions.includes('ta.analytics.assigned') || permissions.includes('ta.analytics.global') || permissions.includes('ta.manage') || permissions.includes('*'),
            company: normalizedCompany,  // Always includes enabledModules
            // Dossier completeness gate
            dossierStatus: {
                isComplete: dossierStatus.isComplete,
                missingSections: dossierStatus.missingSections,
                missingFields: dossierStatus.missingFields
            }
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Server Error' });
    }
};

const getUserById = async (req, res) => {
    try {
        const includeDeleted = req.query.includeDeleted === 'true';
        const user = await User.findOne(
            { _id: req.params.id, companyId: req.companyId },
            null,
            includeDeleted ? { includeDeleted: true } : undefined
        )
            .select('firstName lastName email roles reportingManagers department departmentRef designationRef workLocation employmentType employeeCode joiningDate isActive isDeleted profilePicture profilePictureMetadata createdAt updatedAt attendanceMode attendanceShiftCode isTotalWorkforce nonWorkforceType')
            .populate('roles', 'name isSystem')
            .populate('departmentRef', 'name code')
            .populate('designationRef', 'title level')
            .populate('reportingManagers', 'firstName lastName email profilePicture')
            .lean();

        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        if (!user.profilePicture) {
            try {
                const OnboardingEmployee = require('../onboarding/model/onboardingEmployee.model');
                const obEmp = await OnboardingEmployee.findOne({
                    transferredToUserId: user._id,
                    companyId: req.companyId
                }).select('documents').lean();

                if (obEmp && Array.isArray(obEmp.documents)) {
                    const photoDoc = obEmp.documents.find(
                        doc => (doc.type === 'live_photo' || doc.requireLivePhoto) && doc.url
                    ) || obEmp.documents.find(
                        doc => doc.type === 'passport_photo' && doc.url
                    );

                    if (photoDoc && photoDoc.url) {
                        const meta = photoDoc.livePhotoMetadata || {};
                        const lat = (meta.latitude !== undefined && meta.latitude !== null && meta.latitude !== '') ? Number(meta.latitude) : null;
                        const lng = (meta.longitude !== undefined && meta.longitude !== null && meta.longitude !== '') ? Number(meta.longitude) : null;
                        const capturedDate = meta.capturedAt ? new Date(meta.capturedAt) : (photoDoc.uploadedAt || new Date());
                        const profilePictureMetadata = {
                            latitude: (lat !== null && !isNaN(lat)) ? lat : null,
                            longitude: (lng !== null && !isNaN(lng)) ? lng : null,
                            timestamp: isNaN(capturedDate.getTime()) ? new Date() : capturedDate,
                            address: String(meta.address || '').trim()
                        };

                        user.profilePicture = photoDoc.url;
                        user.profilePictureMetadata = profilePictureMetadata;
                        await User.findByIdAndUpdate(user._id, {
                            profilePicture: photoDoc.url,
                            profilePictureMetadata: profilePictureMetadata
                        });
                    }
                }
            } catch (syncErr) {
                console.error('[getUserById] Live photo sync error:', syncErr.message);
            }
        }

        // Fetch direct reports to allow frontend checkbox pre-filling
        const directReports = await User.find({
            reportingManagers: user._id,
            companyId: req.companyId
        }).select('_id firstName lastName email').lean();

        user.directReports = directReports;
        user.isProtectedPrimaryAdmin = await isProtectedPrimaryAdminUser(user, req.companyId);

        const roleIds = (user.roles || []).map(r => r._id || r);
        try {
            const resolvedRoleContext = await resolveRolesWithInheritance({
                roleIds,
                companyId: req.companyId
            });
            user.permissions = resolvedRoleContext.permissionKeys || [];
        } catch (resolveErr) {
            user.permissions = [];
        }

        res.json(user);
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Server Error' });
    }
};

// TEMP DEBUG: Remove after fixing isTAParticipant issue
const debugTA = async (req, res) => {
    try {
        const user = await User.findOne({ _id: req.user._id, companyId: req.companyId }).populate({ path: 'roles', populate: { path: 'permissions' } });
        const permissions = [...new Set(user.roles.flatMap(r => (r.permissions || []).filter(p => p).map(p => p.key)))];

        const taParticipantHRRs = await HiringRequest.find({
            companyId: req.companyId,
            $or: [
                { createdBy: req.user._id },
                { 'ownership.hiringManager': req.user._id },
                { assignedUsers: req.user._id },
                ...(getAssignedClientNames(req.user).length > 0 ? [{ client: { $in: getAssignedClientNames(req.user) } }] : [])
            ]
        }).select('requestId createdBy ownership.hiringManager assignedUsers').lean();

        const panelHRRs = await HiringRequest.find({ 'ownership.interviewPanel': req.user._id, companyId: req.companyId }).select('requestId').lean();

        const assignedCandidates = await Candidate.find({ 'interviewRounds.assignedTo': req.user._id, companyId: req.companyId }).select('candidateName hiringRequestId').lean();

        const approverHRRs = await HiringRequest.find({ 'approvalChain.approvers': req.user._id, companyId: req.companyId }).select('requestId').lean();

        res.json({
            userId: req.user._id,
            email: user.email,
            roles: user.roles.map(r => r.name),
            permissions,
            taParticipantHRRs: taParticipantHRRs.map(h => h.requestId),
            panelHRRs: panelHRRs.map(h => h.requestId),
            assignedCandidates: assignedCandidates.map(c => c.candidateName),
            approverHRRs: approverHRRs.map(h => h.requestId),
            calculatedIsTAParticipant: taParticipantHRRs.length > 0 || panelHRRs.length > 0 || assignedCandidates.length > 0
        });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

const toggleUserStatus = async (req, res) => {
    try {
        const user = await User.findOne(
            { _id: req.params.id, companyId: req.companyId },
            null,
            { includeDeleted: true }
        );
        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        if (user.isDeleted) {
            return res.status(400).json({ message: 'Users in the recycle bin cannot be activated or deactivated.' });
        }

        if (user.isActive && await isProtectedPrimaryAdminUser(user, req.companyId)) {
            return res.status(403).json({ message: 'The main admin created by Super Admin cannot be deactivated.' });
        }

        user.isActive = !user.isActive;

        await user.save();

        void dispatchEmployeeWebhook({
            companyId: req.companyId,
            company: req.company,
            userId: user._id,
            event: user.isActive ? 'employee.activated' : 'employee.deactivated'
        }).catch((webhookError) => {
            console.error('[PayrollWebhook] toggleUserStatus failed:', webhookError.message);
        });

        res.json({
            message: `User ${user.isActive ? 'activated' : 'deactivated'} successfully`,
            isActive: user.isActive
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Server Error' });
    }
};

const deleteUser = async (req, res) => {
    try {
        const user = await User.findOne(
            { _id: req.params.id, companyId: req.companyId },
            null,
            { includeDeleted: true }
        );
        if (!user) {
            return res.status(404).json({ message: 'User not found' });
        }

        if (user.isDeleted) {
            return res.status(400).json({ message: 'User is already in the recycle bin.' });
        }

        if (await isProtectedPrimaryAdminUser(user, req.companyId)) {
            return res.status(403).json({ message: 'The main admin created by Super Admin cannot be moved to the bin.' });
        }

        user.isActive = false;
        user.isDeleted = true;
        user.deletedAt = new Date();
        user.deletedBy = req.user._id;
        await user.save();

        res.json({ message: 'User moved to bin' });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: 'Server Error' });
    }
};

module.exports = {
    getUsers,
    createUser,
    updateUserRole,
    updateUser,
    getMyTeam,
    getMyself,
    getUserById,
    toggleUserStatus,
    deleteUser,
    debugTA
};
const getAssignedClientNames = (user) => (
    [...new Set(
        (Array.isArray(user?.taAssignedClients) ? user.taAssignedClients : [])
            .map((client) => String(client || '').trim())
            .filter(Boolean)
    )]
);
