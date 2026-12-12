const mongoose = require('mongoose');
const bcrypt = require('bcrypt');
const softDeletePlugin = require('../../../common/utils/softDeletePlugin');

const atsVendorAccessSchema = new mongoose.Schema({
    companyId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Company',
        required: true,
        index: true
    },
    accessCode: {
        type: String,
        required: true,
        trim: true
    },
    roleType: {
        type: String,
        enum: ['internal_recruiter', 'external_vendor'],
        required: true
    },
    linkedUserId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null
    },
    name: {
        type: String,
        required: true,
        trim: true
    },
    organizationName: {
        type: String,
        default: '',
        trim: true
    },
    email: {
        type: String,
        required: true,
        lowercase: true,
        trim: true
    },
    phone: {
        type: String,
        default: '',
        trim: true
    },
    passwordHash: {
        type: String,
        required: true,
        select: false
    },
    accessType: {
        type: String,
        enum: ['temporary', 'permanent'],
        default: 'temporary'
    },
    expiresAt: {
        type: Date,
        default: null
    },
    status: {
        type: String,
        enum: ['active', 'expired', 'deactivated'],
        default: 'active',
        index: true
    },
    permissions: {
        canViewAssignedPositions: { type: Boolean, default: true },
        canUploadResumes: { type: Boolean, default: true },
        canViewSubmissionStatus: { type: Boolean, default: true },
        canViewAiScore: { type: Boolean, default: false }
    },
    tokenVersion: {
        type: Number,
        default: 0
    },
    mustResetPassword: {
        type: Boolean,
        default: false
    },
    lastLoginAt: {
        type: Date,
        default: null
    },
    expiryWarningSentAt: {
        type: Date,
        default: null
    },
    createdBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true
    },
    deactivatedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null
    },
    deactivatedAt: {
        type: Date,
        default: null
    }
}, {
    timestamps: true,
    collection: 'ats_vendor_access'
});

atsVendorAccessSchema.plugin(softDeletePlugin);
atsVendorAccessSchema.index({ companyId: 1, accessCode: 1 }, { unique: true });
atsVendorAccessSchema.index(
    { companyId: 1, email: 1 },
    { unique: true, partialFilterExpression: { isDeleted: { $ne: true } } }
);
atsVendorAccessSchema.index({ status: 1, accessType: 1, expiresAt: 1 });

atsVendorAccessSchema.methods.comparePassword = async function (candidatePassword) {
    if (!this.passwordHash) return false;
    return bcrypt.compare(String(candidatePassword || ''), this.passwordHash);
};

module.exports = mongoose.model('AtsVendorAccess', atsVendorAccessSchema);
