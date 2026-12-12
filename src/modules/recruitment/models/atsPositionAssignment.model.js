const mongoose = require('mongoose');
const softDeletePlugin = require('../../../common/utils/softDeletePlugin');

const atsPositionAssignmentSchema = new mongoose.Schema({
    companyId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Company',
        required: true,
        index: true
    },
    positionId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AtsPosition',
        required: true,
        index: true
    },
    assigneeKind: {
        type: String,
        enum: ['user', 'vendor_access'],
        required: true
    },
    roleType: {
        type: String,
        enum: ['internal_recruiter', 'external_vendor'],
        required: true
    },
    userId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null,
        index: true
    },
    vendorAccessId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AtsVendorAccess',
        default: null,
        index: true
    },
    assigneeCode: {
        type: String,
        default: '',
        trim: true
    },
    assigneeName: {
        type: String,
        required: true,
        trim: true
    },
    assigneeEmail: {
        type: String,
        default: '',
        lowercase: true,
        trim: true
    },
    accessType: {
        type: String,
        enum: ['temporary', 'permanent'],
        default: 'permanent'
    },
    expiresAt: {
        type: Date,
        default: null
    },
    status: {
        type: String,
        enum: ['active', 'expired', 'revoked'],
        default: 'active',
        index: true
    },
    permissions: {
        canUploadResumes: { type: Boolean, default: true },
        canViewOwnSubmissions: { type: Boolean, default: true },
        canViewSubmissionStatus: { type: Boolean, default: true }
    },
    submissionCount: {
        type: Number,
        default: 0
    },
    lastSubmittedAt: {
        type: Date,
        default: null
    },
    expiryWarningSentAt: {
        type: Date,
        default: null
    },
    assignedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true
    },
    revokedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null
    },
    revokedAt: {
        type: Date,
        default: null
    }
}, {
    timestamps: true,
    collection: 'ats_position_assignments'
});

atsPositionAssignmentSchema.plugin(softDeletePlugin);
atsPositionAssignmentSchema.index({ companyId: 1, positionId: 1, status: 1 });
atsPositionAssignmentSchema.index({ companyId: 1, userId: 1, status: 1 });
atsPositionAssignmentSchema.index({ companyId: 1, vendorAccessId: 1, status: 1 });
atsPositionAssignmentSchema.index({ status: 1, accessType: 1, expiresAt: 1 });

module.exports = mongoose.model('AtsPositionAssignment', atsPositionAssignmentSchema);
