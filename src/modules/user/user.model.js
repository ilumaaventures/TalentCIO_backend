const mongoose = require('mongoose');
const bcrypt = require('bcrypt');
const softDeletePlugin = require('../../common/utils/softDeletePlugin');

const userSchema = new mongoose.Schema({
    email: {
        type: String,
        required: true,
        lowercase: true,
        trim: true
    },
    password: {
        type: String,
        required: true
    },
    firstName: String,
    lastName: String,
    roles: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Role'
    }],
    isActive: {
        type: Boolean,
        default: true
    },
    isInterviewer: {
        type: Boolean,
        default: false
    },
    isPulledByCalledBy: {
        type: Boolean,
        default: false
    },
    department: String,
    departmentRef: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Department',
        default: null
    },
    designationRef: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Designation',
        default: null
    },
    employmentType: {
        type: String,
        default: 'Full Time'
    },
    isTotalWorkforce: {
        type: Boolean,
        default: true
    },
    nonWorkforceType: {
        type: String,
        enum: ['Internal', 'Vendor', null],
        default: null
    },
    profilePicture: {
        type: String,
        default: ''
    },
    profilePictureMetadata: {
        latitude: {
            type: Number,
            default: null
        },
        longitude: {
            type: Number,
            default: null
        },
        timestamp: {
            type: Date,
            default: null
        },
        address: {
            type: String,
            default: ''
        }
    },
    workLocation: {
        type: String,
        default: ''
    },
    employeeCode: String,
    reportingManagers: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User'
    }],
    taAssignedClients: [{
        type: String,
        trim: true
    }],
    joiningDate: Date,
    dateOfLeaving: Date,
    employeeProfile: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'EmployeeProfile'
    },
    dossierStatus: {
        type: String,
        enum: ['Incomplete', 'Pending Verification', 'Verified'],
        default: 'Incomplete'
    },
    tokenVersion: {
        type: Number,
        default: 0
    },
    companyId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Company',
        index: true
    },
    attendanceMode: {
        type: String,
        enum: ['clock_in_out', 'present_only'],
        default: 'clock_in_out'
    },
    attendanceShiftCode: {
        type: String,
        default: 'general',
        trim: true,
        lowercase: true
    },
    isPasswordResetRequired: {
        type: Boolean,
        default: true
    },
    otp: {
        type: String,
        default: null
    },
    otpExpires: {
        type: Date,
        default: null
    },
    flexWeeklyOffCount: {
        type: Number,
        default: null
    },
    customFlexibleOffDays: {
        type: [String],
        default: []
    }
}, { timestamps: true });

userSchema.index({ companyId: 1, isActive: 1 });
userSchema.index({ companyId: 1, isInterviewer: 1 });
userSchema.index({ companyId: 1, isPulledByCalledBy: 1 });
userSchema.index({ companyId: 1, roles: 1, isActive: 1 });
userSchema.index({ companyId: 1, department: 1 });
userSchema.index({ companyId: 1, reportingManagers: 1 });
userSchema.index({ companyId: 1, taAssignedClients: 1 });
userSchema.index(
    { companyId: 1, email: 1 },
    {
        unique: true,
        partialFilterExpression: {
            isDeleted: false
        }
    }
);
userSchema.index(
    { companyId: 1, employeeCode: 1 },
    {
        unique: true,
        partialFilterExpression: {
            employeeCode: { $type: 'string', $gt: '' }
        }
    }
);
userSchema.index({ companyId: 1, isDeleted: 1 });
userSchema.index({ email: 1, isActive: 1 });

// Encrypt password before save and handle token invalidation
userSchema.pre('save', async function () {
    // 1. Password Encryption
    if (this.isModified('password')) {
        try {
            const salt = await bcrypt.genSalt(10);
            this.password = await bcrypt.hash(this.password, salt);
        } catch (err) {
            throw err;
        }
    }

    // 2. Token Invalidation (Logout on detail update)
    // If any of these fields are modified, increment tokenVersion to log the user out
    const securityFields = ['firstName', 'lastName', 'email', 'password', 'roles', 'isActive', 'isDeleted', 'taAssignedClients'];
    const isSecurityModified = securityFields.some(field => this.isModified(field));

    if (isSecurityModified && !this.isNew) {
        this.tokenVersion = (this.tokenVersion || 0) + 1;
        console.log(`[AUTH] tokenVersion incremented for ${this.email} due to security field change.`);
    }
});

userSchema.pre('save', async function () {
    if (this.isModified('joiningDate') && this.joiningDate) {
        try {
            const EmployeeProfile = mongoose.model('EmployeeProfile');
            await EmployeeProfile.updateOne(
                { user: this._id },
                { 
                    $set: { 
                        'employment.joiningDate': this.joiningDate,
                        'personal.joiningDate': this.joiningDate
                    } 
                }
            );
        } catch (err) {
            console.error('Error syncing joiningDate to EmployeeProfile:', err);
        }
    }
});

userSchema.methods.matchPassword = async function (enteredPassword) {
    return await bcrypt.compare(enteredPassword, this.password);
};

userSchema.index({ companyId: 1, departmentRef: 1 });
userSchema.index({ companyId: 1, designationRef: 1 });

userSchema.plugin(softDeletePlugin);

module.exports = mongoose.model('User', userSchema);
