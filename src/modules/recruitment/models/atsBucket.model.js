const mongoose = require('mongoose');
const softDeletePlugin = require('../../../common/utils/softDeletePlugin');

const atsBucketSchema = new mongoose.Schema({
    companyId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Company',
        required: true,
        index: true
    },
    positionId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AtsPosition',
        required: true
    },
    bucketCode: {
        type: String,
        required: true,
        trim: true
    },
    title: {
        type: String,
        default: '',
        trim: true
    },
    candidateIds: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AtsCandidate'
    }],
    lastClientSharedAt: {
        type: Date,
        default: null
    },
    totalClientSubmissions: {
        type: Number,
        default: 0
    },
    createdBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null
    }
}, {
    timestamps: true,
    collection: 'ats_buckets'
});

atsBucketSchema.plugin(softDeletePlugin);
atsBucketSchema.index({ companyId: 1, positionId: 1 }, { unique: true, partialFilterExpression: { isDeleted: { $ne: true } } });
atsBucketSchema.index({ companyId: 1, bucketCode: 1 }, { unique: true });

module.exports = mongoose.model('AtsBucket', atsBucketSchema);
