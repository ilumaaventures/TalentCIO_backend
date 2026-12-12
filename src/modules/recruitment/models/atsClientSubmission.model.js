const mongoose = require('mongoose');
const softDeletePlugin = require('../../../common/utils/softDeletePlugin');

const submittedCandidateEntrySchema = new mongoose.Schema({
    candidateId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AtsCandidate',
        required: true
    },
    // Auto-populated & editable snapshot sent to client
    candidateName: { type: String, required: true, trim: true },
    email: { type: String, default: '', trim: true },
    phone: { type: String, default: '', trim: true },
    totalExperience: { type: Number, default: 0 },
    relevantExperience: { type: Number, default: 0 },
    currentCompany: { type: String, default: '', trim: true },
    currentCTC: { type: String, default: '', trim: true },
    expectedCTC: { type: String, default: '', trim: true },
    primarySkills: { type: [String], default: [] },
    currentLocation: { type: String, default: '', trim: true },
    preferredLocation: { type: String, default: '', trim: true },
    noticePeriod: { type: String, default: '', trim: true },
    resumeUrl: { type: String, default: '', trim: true },
    resumeFileName: { type: String, default: '', trim: true },
    // Client-specific submission details
    rateCardType: {
        type: String,
        enum: ['Monthly', 'Hourly', 'Daily', 'Fixed Fee', 'Percentage', 'Custom'],
        default: 'Monthly'
    },
    billingRate: { type: String, default: '', trim: true },
    proposedCTC: { type: String, default: '', trim: true },
    noticePeriodConfirmed: { type: String, default: '', trim: true },
    candidateAvailability: { type: String, default: '', trim: true },
    additionalClientInfo: { type: String, default: '', trim: true },
    submissionComment: { type: String, default: '', trim: true },
    // Client Feedback Tracking
    clientStatus: {
        type: String,
        enum: [
            'Submitted to Client',
            'Client Shortlisted',
            'Interview Scheduled',
            'Interview Completed',
            'Selected',
            'Offered',
            'Joined',
            'Client Rejected',
            'Dropped'
        ],
        default: 'Submitted to Client'
    },
    clientFeedback: { type: String, default: '' },
    clientFeedbackBy: { type: String, default: '' },
    clientFeedbackAt: { type: Date, default: null }
}, { _id: true });

const atsClientSubmissionSchema = new mongoose.Schema({
    companyId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Company',
        required: true,
        index: true
    },
    submissionCode: {
        type: String,
        required: true,
        trim: true
    },
    positionId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'AtsPosition',
        required: true,
        index: true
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
    clientId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Client',
        default: null
    },
    clientName: {
        type: String,
        required: true,
        trim: true
    },
    channel: {
        type: String,
        enum: ['email', 'portal', 'both'],
        default: 'both'
    },
    templateKey: {
        type: String,
        default: 'talentcio_standard',
        trim: true
    },
    toEmails: { type: [String], default: [] },
    ccEmails: { type: [String], default: [] },
    bccEmails: { type: [String], default: [] },
    emailSubject: { type: String, default: '', trim: true },
    emailMessage: { type: String, default: '' },
    footerMessage: { type: String, default: '' },
    submissionComments: { type: String, default: '' },
    includeZipBundle: { type: Boolean, default: true },
    includeExcelSummary: { type: Boolean, default: true },
    includePdfSummary: { type: Boolean, default: true },
    generatedBundles: {
        zipFileName: { type: String, default: '' },
        excelFileName: { type: String, default: '' },
        pdfFileName: { type: String, default: '' }
    },
    candidates: {
        type: [submittedCandidateEntrySchema],
        default: []
    },
    portalAccessToken: {
        type: String,
        required: true,
        index: true
    },
    portalExpiresAt: {
        type: Date,
        default: null
    },
    submittedByUserId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true
    },
    submittedByName: {
        type: String,
        default: '',
        trim: true
    },
    submittedAt: {
        type: Date,
        default: Date.now,
        index: true
    }
}, {
    timestamps: true,
    collection: 'ats_client_submissions'
});

atsClientSubmissionSchema.plugin(softDeletePlugin);
atsClientSubmissionSchema.index({ companyId: 1, submissionCode: 1 }, { unique: true });
atsClientSubmissionSchema.index({ companyId: 1, positionId: 1, submittedAt: -1 });

module.exports = mongoose.model('AtsClientSubmission', atsClientSubmissionSchema);
