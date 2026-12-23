const mongoose = require('mongoose');
const softDeletePlugin = require('../../../common/utils/softDeletePlugin');

const salaryBudgetSchema = new mongoose.Schema({
    min: { type: Number, default: null },
    max: { type: Number, default: null },
    currency: { type: String, default: 'INR', trim: true },
    period: { type: String, enum: ['Annual', 'Monthly', 'Hourly', 'Daily'], default: 'Annual' },
    isNegotiable: { type: Boolean, default: false },
    displayText: { type: String, default: '', trim: true }
}, { _id: false });

const publishingSchema = new mongoose.Schema({
    internal: { type: Boolean, default: false },
    internalPublishedAt: { type: Date, default: null },
    resourceGateway: { type: Boolean, default: false },
    resourceGatewayPublishedAt: { type: Date, default: null },
    linkedin: { type: Boolean, default: false },
    linkedinJobId: { type: String, default: '', trim: true },
    linkedinStatus: {
        type: String,
        enum: ['not_published', 'published', 'pending_oauth', 'failed', 'unpublished'],
        default: 'not_published'
    },
    linkedinPostUrl: { type: String, default: '', trim: true },
    linkedinPostText: { type: String, default: '' },
    linkedinPublishedAt: { type: Date, default: null },
    linkedinError: { type: String, default: '' }
}, { _id: false });

const jdSourceSchema = new mongoose.Schema({
    fileName: { type: String, default: '', trim: true },
    fileUrl: { type: String, default: '', trim: true },
    filePublicId: { type: String, default: '', trim: true },
    mimeType: { type: String, default: '', trim: true },
    rawText: { type: String, default: '' },
    parserMode: { type: String, enum: ['manual', 'ai', 'heuristic'], default: 'manual' },
    parserProvider: { type: String, default: '' },
    parsedAt: { type: Date, default: null }
}, { _id: false });

const atsPositionSchema = new mongoose.Schema({
    companyId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Company',
        required: true,
        index: true
    },
    positionCode: {
        type: String,
        required: true,
        trim: true
    },
    title: {
        type: String,
        required: true,
        trim: true
    },
    department: {
        type: String,
        default: '',
        trim: true
    },
    clientId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Client',
        default: null
    },
    clientName: {
        type: String,
        default: '',
        trim: true
    },
    requiredSkills: {
        type: [String],
        default: []
    },
    niceToHaveSkills: {
        type: [String],
        default: []
    },
    experienceMin: {
        type: Number,
        default: 0,
        min: 0
    },
    experienceMax: {
        type: Number,
        default: null,
        min: 0
    },
    experienceText: {
        type: String,
        default: '',
        trim: true
    },
    location: {
        type: String,
        default: '',
        trim: true
    },
    workMode: {
        type: String,
        enum: ['Onsite', 'Hybrid', 'Remote', 'Flexible'],
        default: 'Onsite'
    },
    employmentType: {
        type: String,
        enum: ['Full-time', 'Part-time', 'Contract', 'Freelance', 'Internship'],
        default: 'Full-time'
    },
    salaryBudget: {
        type: salaryBudgetSchema,
        default: () => ({})
    },
    openPositions: {
        type: Number,
        default: 1,
        min: 1
    },
    filledPositions: {
        type: Number,
        default: 0,
        min: 0
    },
    jobDescription: {
        type: String,
        default: ''
    },
    educationalRequirements: {
        type: String,
        default: '',
        trim: true
    },
    additionalRequirements: {
        type: String,
        default: '',
        trim: true
    },
    aiPrompt: {
        type: String,
        default: ''
    },
    interviewQuestions: {
        type: String,
        default: ''
    },
    jdSource: {
        type: jdSourceSchema,
        default: () => ({})
    },
    positionOwnerId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true,
        index: true
    },
    createdBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true
    },
    updatedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null
    },
    status: {
        type: String,
        enum: ['Draft', 'Active', 'Paused', 'Closed'],
        default: 'Draft',
        index: true
    },
    priority: {
        type: String,
        enum: ['High', 'Medium', 'Low'],
        default: 'Medium'
    },
    publishing: {
        type: publishingSchema,
        default: () => ({})
    },
    resumeNotificationSettings: {
        enabled: { type: Boolean, default: false },
        recipientEmail: { type: String, trim: true, lowercase: true, default: '' }
    },
    bucketId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AtsBucket',
        default: null
    },
    bucketCode: {
        type: String,
        default: '',
        trim: true
    },
    aiScreeningSettings: {
        autoScreenOnUpload: { type: Boolean, default: true },
        minRecommendedScore: { type: Number, default: 60, min: 0, max: 100 },
        customInstructions: { type: String, default: '' }
    },
    publishedAt: { type: Date, default: null },
    pausedAt: { type: Date, default: null },
    closedAt: { type: Date, default: null },
    sourceHiringRequestId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'HiringRequest',
        default: null,
        index: true
    }
}, {
    timestamps: true,
    collection: 'ats_positions'
});

atsPositionSchema.plugin(softDeletePlugin);
atsPositionSchema.index({ companyId: 1, positionCode: 1 }, { unique: true });
atsPositionSchema.index({ companyId: 1, status: 1, createdAt: -1 });
atsPositionSchema.index({ companyId: 1, positionOwnerId: 1, status: 1 });
atsPositionSchema.index({ 'publishing.resourceGateway': 1, status: 1 });
atsPositionSchema.index({ 'publishing.internal': 1, status: 1 });

module.exports = mongoose.model('AtsPosition', atsPositionSchema);
