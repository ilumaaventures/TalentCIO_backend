const mongoose = require('mongoose');
const softDeletePlugin = require('../../../common/utils/softDeletePlugin');

const ATS_CANDIDATE_STATUSES = [
    'Resume Received',
    'Under Review',
    'Approved',
    'Rejected',
    'On Hold',
    'Submitted to Client',
    'Client Shortlisted',
    'Interview Scheduled',
    'Interview Completed',
    'Selected',
    'Offered',
    'Joined',
    'Client Rejected',
    'Dropped'
];

const statusHistorySchema = new mongoose.Schema({
    status: { type: String, enum: ATS_CANDIDATE_STATUSES, required: true },
    previousStatus: { type: String, default: '' },
    changedByName: { type: String, default: '' },
    changedByRole: { type: String, default: '' },
    changedByUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    changedByVendorId: { type: mongoose.Schema.Types.ObjectId, ref: 'AtsVendorAccess', default: null },
    comment: { type: String, default: '' },
    changedAt: { type: Date, default: Date.now }
}, { _id: false });

const reviewCommentSchema = new mongoose.Schema({
    text: { type: String, required: true, trim: true },
    commentType: {
        type: String,
        enum: ['internal_note', 'screening_note', 'info_request', 'client_feedback', 'system'],
        default: 'internal_note'
    },
    authorName: { type: String, default: '' },
    authorRole: { type: String, default: '' },
    authorUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    createdAt: { type: Date, default: Date.now }
}, { _id: true });

const aiScreeningSchema = new mongoose.Schema({
    status: {
        type: String,
        enum: ['not_screened', 'screened', 'failed'],
        default: 'not_screened'
    },
    matchScore: { type: Number, default: 0, min: 0, max: 100 },
    starRating: { type: Number, default: 0, min: 0, max: 5 },
    matchedSkills: { type: [String], default: [] },
    missingSkills: { type: [String], default: [] },
    keyInsight: { type: String, default: '' },
    summary: { type: String, default: '' },
    relevantExperience: { type: String, default: '' },
    potentialGaps: { type: [String], default: [] },
    recommendation: {
        type: String,
        enum: ['Strong Match', 'Good Match', 'Moderate Match', 'Weak Match', 'Pending'],
        default: 'Pending'
    },
    advisoryOnly: { type: Boolean, default: true },
    provider: { type: String, default: '' },
    screenedAt: { type: Date, default: null }
}, { _id: false });

const atsCandidateSchema = new mongoose.Schema({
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
    candidateCode: {
        type: String,
        default: '',
        trim: true
    },
    candidateName: {
        type: String,
        required: true,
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
    normalizedMobile: {
        type: String,
        default: '',
        index: true
    },
    totalExperience: {
        type: Number,
        default: 0,
        min: 0
    },
    relevantExperience: {
        type: Number,
        default: 0,
        min: 0
    },
    currentCompany: {
        type: String,
        default: '',
        trim: true
    },
    currentDesignation: {
        type: String,
        default: '',
        trim: true
    },
    currentCTC: {
        type: String,
        default: '',
        trim: true
    },
    expectedCTC: {
        type: String,
        default: '',
        trim: true
    },
    primarySkills: {
        type: [String],
        default: []
    },
    secondarySkills: {
        type: [String],
        default: []
    },
    education: {
        type: String,
        default: '',
        trim: true
    },
    currentLocation: {
        type: String,
        default: '',
        trim: true
    },
    preferredLocation: {
        type: String,
        default: '',
        trim: true
    },
    noticePeriod: {
        type: String,
        default: '',
        trim: true
    },
    availabilityLabel: {
        type: String,
        default: '',
        trim: true
    },
    resumeUrl: {
        type: String,
        required: false,
        default: '',
        trim: true
    },
    resumePublicId: {
        type: String,
        default: '',
        trim: true
    },
    resumeFileName: {
        type: String,
        default: '',
        trim: true
    },
    resumeMimeType: {
        type: String,
        default: '',
        trim: true
    },
    resumeSizeBytes: {
        type: Number,
        default: 0
    },
    resumeRawText: {
        type: String,
        default: ''
    },
    resumeContentHash: {
        type: String,
        default: '',
        index: true
    },
    submittedByType: {
        type: String,
        enum: ['internal_recruiter', 'external_vendor', 'position_owner', 'admin', 'public_applicant'],
        default: 'internal_recruiter'
    },
    source: {
        type: String,
        trim: true,
        default: ''
    },
    submittedByUserId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null,
        index: true
    },
    submittedByVendorId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AtsVendorAccess',
        default: null,
        index: true
    },
    submittedByName: {
        type: String,
        default: '',
        trim: true
    },
    submittedByCode: {
        type: String,
        default: '',
        trim: true
    },
    submittedByOrg: {
        type: String,
        default: '',
        trim: true
    },
    assignmentId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AtsPositionAssignment',
        default: null
    },
    submittedAt: {
        type: Date,
        default: Date.now,
        index: true
    },
    atsStatus: {
        type: String,
        enum: ATS_CANDIDATE_STATUSES,
        default: 'Resume Received',
        index: true
    },
    taStatus: {
        type: String,
        default: '',
        trim: true
    },
    statusHistory: {
        type: [statusHistorySchema],
        default: []
    },
    reviewDecision: {
        type: String,
        enum: ['Pending', 'Approved', 'Rejected', 'On Hold', 'Info Requested'],
        default: 'Pending',
        index: true
    },
    reviewedByUserId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null
    },
    reviewedByName: {
        type: String,
        default: ''
    },
    reviewedAt: {
        type: Date,
        default: null
    },
    infoRequestedMessage: {
        type: String,
        default: ''
    },
    reviewComments: {
        type: [reviewCommentSchema],
        default: []
    },
    aiScreening: {
        type: aiScreeningSchema,
        default: () => ({})
    },
    isInApprovedBucket: {
        type: Boolean,
        default: false,
        index: true
    },
    bucketId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AtsBucket',
        default: null
    },
    bucketAddedAt: {
        type: Date,
        default: null
    },
    duplicateFlags: {
        wasDuplicateDetected: { type: Boolean, default: false },
        matchedAcrossPositions: { type: Boolean, default: false },
        matchedOtherVendor: { type: Boolean, default: false },
        matchedCandidateIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'AtsCandidate' }],
        overrideReason: { type: String, default: '' }
    },
    latestClientSubmissionId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AtsClientSubmission',
        default: null
    },
    clientFeedback: {
        status: { type: String, default: '' },
        comment: { type: String, default: '' },
        interviewDate: { type: Date, default: null },
        updatedAt: { type: Date, default: null }
    },
    sourceTaCandidateId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Candidate',
        default: null,
        index: true
    }
}, {
    timestamps: true,
    collection: 'ats_candidates'
});

atsCandidateSchema.plugin(softDeletePlugin);
atsCandidateSchema.index({ companyId: 1, positionId: 1, atsStatus: 1, submittedAt: -1 });
atsCandidateSchema.index({ companyId: 1, positionId: 1, reviewDecision: 1 });
atsCandidateSchema.index({ companyId: 1, positionId: 1, isInApprovedBucket: 1 });
atsCandidateSchema.index({ companyId: 1, email: 1 });
atsCandidateSchema.index({ companyId: 1, normalizedMobile: 1 });
atsCandidateSchema.index({ companyId: 1, resumeContentHash: 1 });
atsCandidateSchema.index({ companyId: 1, submittedByVendorId: 1, submittedAt: -1 });

module.exports = mongoose.model('AtsCandidate', atsCandidateSchema);
module.exports.ATS_CANDIDATE_STATUSES = ATS_CANDIDATE_STATUSES;
