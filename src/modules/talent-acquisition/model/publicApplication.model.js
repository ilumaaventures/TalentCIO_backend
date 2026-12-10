const mongoose = require('mongoose');
const { normalizeCandidateName } = require('../utils/nameFormatter');

const publicApplicationSchema = new mongoose.Schema({
    hiringRequestId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'HiringRequest',
        required: false,
        index: true
    },
    desiredPosition: { type: String, trim: true },
    companyId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Company',
        required: false,
        index: true
    },
    applicantId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Applicant',
        index: true
    },

    candidateName: { type: String, required: true, trim: true },
    email: { type: String, required: true, trim: true, lowercase: true },
    mobile: { type: String, required: true, trim: true },
    location: { type: String, trim: true },
    nationality: { type: String, trim: true },
    currentCompany: { type: String, trim: true },
    totalExperienceYears: { type: Number, min: 0 },
    currentCTC: { type: Number, min: 0 },
    expectedCTC: { type: Number, min: 0 },
    noticePeriod: { type: Number, min: 0 },
    mustHaveSkills: [{
        skill: { type: String, trim: true },
        experience: { type: Number, min: 0 }
    }],
    workExperience: [{
        companyName: { type: String, trim: true },
        role: { type: String, trim: true },
        jobTitle: { type: String, trim: true },
        fromDate: { type: String, trim: true },
        toDate: { type: String, trim: true },
        startMonth: { type: Number, min: 1, max: 12 },
        startYear: { type: Number },
        endMonth: { type: Number, min: 1, max: 12 },
        endYear: { type: Number },
        isCurrent: { type: Boolean, default: false },
        experienceYears: { type: Number, min: 0 }
    }],
    experienceGaps: [{
        fromDate: { type: String, trim: true },
        toDate: { type: String, trim: true },
        durationDays: { type: Number, min: 0 },
        durationMonths: { type: Number, min: 0 },
        durationLabel: { type: String, trim: true },
        previousCompany: { type: String, trim: true },
        previousRole: { type: String, trim: true },
        nextCompany: { type: String, trim: true },
        nextRole: { type: String, trim: true },
        explanation: { type: String, trim: true, maxlength: 1000 }
    }],
    hasExperienceGap: { type: Boolean, default: false },
    declarationAccepted: { type: Boolean, default: false },
    declarationAcceptedAt: { type: Date },
    coverNote: { type: String, trim: true, maxlength: 1000 },

    resumeUrl: { type: String, required: true },
    resumePublicId: { type: String, required: true },
    profileSnapshot: { type: mongoose.Schema.Types.Mixed, default: null },

    reviewStatus: {
        type: String,
        enum: ['Pending Review', 'Shortlisted', 'Rejected', 'Transferred'],
        default: 'Pending Review'
    },
    reviewNote: { type: String, trim: true },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    reviewedAt: { type: Date },

    transferredCandidateId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'Candidate'
    },
    transferredHiringRequestId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'HiringRequest'
    },
    transferredAt: { type: Date },
    transferredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },

    source: { type: String, default: 'Public Job Board' },
}, { timestamps: true });

publicApplicationSchema.index({ hiringRequestId: 1, email: 1 }, { unique: true, sparse: true });
publicApplicationSchema.index({ hiringRequestId: 1, reviewStatus: 1 });
publicApplicationSchema.index({ companyId: 1, createdAt: -1 });
publicApplicationSchema.index({ companyId: 1, reviewStatus: 1, createdAt: -1 });
publicApplicationSchema.index({ email: 1, createdAt: -1 });
publicApplicationSchema.index({ applicantId: 1, createdAt: -1 });
publicApplicationSchema.index({ mobile: 1 });

publicApplicationSchema.pre('validate', function normalizePublicAppName() {
    if (this.candidateName && (this.isNew || this.isModified('candidateName'))) {
        this.candidateName = normalizeCandidateName(this.candidateName);
    }
});

module.exports = mongoose.model('PublicApplication', publicApplicationSchema);
