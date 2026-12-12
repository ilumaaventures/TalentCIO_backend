const mongoose = require('mongoose');

const atsActivityLogSchema = new mongoose.Schema({
    companyId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Company',
        required: true,
        index: true
    },
    positionId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AtsPosition',
        default: null,
        index: true
    },
    candidateId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AtsCandidate',
        default: null,
        index: true
    },
    submissionId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AtsClientSubmission',
        default: null
    },
    assignmentId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AtsPositionAssignment',
        default: null
    },
    action: {
        type: String,
        required: true,
        trim: true,
        index: true
    },
    description: {
        type: String,
        default: ''
    },
    actorType: {
        type: String,
        enum: ['user', 'vendor', 'client', 'system'],
        default: 'user'
    },
    actorUserId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null
    },
    actorVendorId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AtsVendorAccess',
        default: null
    },
    actorName: {
        type: String,
        default: ''
    },
    metadata: {
        type: mongoose.Schema.Types.Mixed,
        default: {}
    },
    createdAt: {
        type: Date,
        default: Date.now,
        index: true
    }
}, {
    timestamps: false,
    collection: 'ats_activity_logs'
});

atsActivityLogSchema.index({ companyId: 1, positionId: 1, createdAt: -1 });

module.exports = mongoose.model('AtsActivityLog', atsActivityLogSchema);
