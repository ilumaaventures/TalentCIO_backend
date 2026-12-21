const express = require('express');
const { requireModule } = require('../../../common/middleware/moduleGuard');
const router = express.Router();
const candidateResumeController = require('../controllers/candidateResumeController');
const candidateSourceController = require('../controllers/candidateSourceController');
const candidateSearchCheckController = require('../controllers/candidateSearchController/candidateCheckController');
const globalSearchController = require('../controllers/candidateSearchController/globalSearchController');
const candidateFilterController = require('../controllers/candidateSearchController/candidateFilterController');
const publicAppSearchController = require('../controllers/candidateSearchController/publicAppSearchController');
const candidateCrudController = require('../controllers/candidateCrudController');
const candidateStatusController = require('../controllers/candidateStatusController');
const candidateDecisionController = require('../controllers/candidateDecisionController');
const candidateInterviewController = require('../controllers/candidateInterviewController');
const candidateSkillController = require('../controllers/candidateSkillController');

const candidateController = {
    uploadResume: candidateResumeController.uploadResume,
    parseResume: candidateResumeController.parseResume,
    uploadLogoResume: candidateResumeController.uploadLogoResume,
    deleteLogoResume: candidateResumeController.deleteLogoResume,

    getCandidateSources: candidateSourceController.getCandidateSources,
    addCandidateSource: candidateSourceController.addCandidateSource,
    deleteCandidateSource: candidateSourceController.deleteCandidateSource,

    checkDuplicateCandidate: candidateSearchCheckController.checkDuplicateCandidate,
    getCandidatesByPulledBy: candidateSearchCheckController.getCandidatesByPulledBy,
    globalSearchCandidates: globalSearchController.globalSearchCandidates,
    getDistinctCandidateSkills: globalSearchController.getDistinctCandidateSkills,
    getCandidateCardFilters: candidateFilterController.getCandidateCardFilters,
    globalSearchPublicApplications: publicAppSearchController.globalSearchPublicApplications,
    getCandidateInterviewDetails: candidateFilterController.getCandidateInterviewDetails,
    getCandidateRoundSummary: candidateFilterController.getCandidateRoundSummary,

    createCandidate: candidateCrudController.createCandidate,
    getCandidatesByHiringRequest: candidateCrudController.getCandidatesByHiringRequest,
    getShortlistedCandidates: candidateCrudController.getShortlistedCandidates,
    getCandidateByIdPayload: candidateCrudController.getCandidateByIdPayload,
    getCandidateById: candidateCrudController.getCandidateById,
    getCandidateDetailsById: candidateCrudController.getCandidateDetailsById,
    updateCandidate: candidateCrudController.updateCandidate,
    deleteCandidate: candidateCrudController.deleteCandidate,
    bulkDeleteCandidates: candidateCrudController.bulkDeleteCandidates,

    updateCandidateStatus: candidateStatusController.updateCandidateStatus,
    updateCandidateRemark: candidateStatusController.updateCandidateRemark,
    updateCandidateInternalRemark: candidateStatusController.updateCandidateInternalRemark,

    updateCandidateDecision: candidateDecisionController.updateCandidateDecision,
    bulkUpdateDecision: candidateDecisionController.bulkUpdateDecision,
    updatePhase2Decision: candidateDecisionController.updatePhase2Decision,
    moveCandidateToPreviousPhase: candidateDecisionController.moveCandidateToPreviousPhase,
    updatePhase3Decision: candidateDecisionController.updatePhase3Decision,
    transferToOnboarding: candidateDecisionController.transferToOnboarding,

    addInterviewRound: candidateInterviewController.addInterviewRound,
    updateInterviewRound: candidateInterviewController.updateInterviewRound,
    deleteInterviewRound: candidateInterviewController.deleteInterviewRound,
    sendInterviewRoundEmail: candidateInterviewController.sendInterviewRoundEmail,
    previewInterviewRoundEmail: candidateInterviewController.previewInterviewRoundEmail,
    getMyScheduledInterviews: candidateInterviewController.getMyScheduledInterviews,
    evaluateInterviewRound: candidateInterviewController.evaluateInterviewRound,
    bulkScheduleInterview: candidateInterviewController.bulkScheduleInterview,

    updateSkillRatings: candidateSkillController.updateSkillRatings,
    addSkillRating: candidateSkillController.addSkillRating,
    deleteSkillRating: candidateSkillController.deleteSkillRating
};
const { protect } = require('../../../common/middleware/authMiddleware');
const { authorizeAny } = require('../../../common/middleware/authorize');
const { upload } = require('../../../config/cloudinary');
const multer = require('multer');
const memoryUpload = multer({ storage: multer.memoryStorage() });
const analyticsCandidatePermissions = ['ta.analytics.assigned', 'ta.analytics.global'];
const candidateViewPermissions = ['ta.candidate.view', 'ta.candidate.manage.assigned', 'ta.candidate.manage.all', 'ta.view', 'ta.manage', ...analyticsCandidatePermissions];
const candidateCreatePermissions = ['ta.candidate.manage.assigned', 'ta.candidate.manage.all', 'ta.candidate.create', 'ta.create', 'ta.manage'];
const candidateEditPermissions = ['ta.candidate.manage.assigned', 'ta.candidate.manage.all', 'ta.candidate.edit', 'ta.candidate.move_phase', 'ta.edit', 'ta.manage'];
const candidateDecisionPermissions = ['ta.candidate.manage.assigned', 'ta.candidate.manage.all', 'ta.candidate.make_decision', 'ta.manage'];
const candidateTransferPermissions = ['ta.candidate.manage.assigned', 'ta.candidate.manage.all', 'ta.candidate.transfer', 'ta.manage'];
const interviewSchedulingPermissions = ['ta.candidate.manage.assigned', 'ta.candidate.manage.all', 'ta.interview.schedule', 'ta.candidate.edit', 'ta.edit', 'ta.manage'];
const interviewEvaluationPermissions = ['ta.candidate.manage.assigned', 'ta.candidate.manage.all', 'ta.interview.evaluate', 'ta.super_approve', 'ta.manage'];

router.use(protect);
router.use(requireModule('talentAcquisition'));
// Base path: /api/ta/candidates

// Upload resume
router.post('/upload-resume/:hiringRequestId', authorizeAny(candidateCreatePermissions), upload.single('resume'), candidateController.uploadResume);

// Upload / delete secondary logo resume for a Relevant candidate
router.post('/:id/logo-resume', authorizeAny(candidateEditPermissions), upload.single('resume'), candidateController.uploadLogoResume);
router.delete('/:id/logo-resume', authorizeAny(candidateEditPermissions), candidateController.deleteLogoResume);

// Parse resume without uploading to Cloudinary
router.post('/parse-resume', authorizeAny(candidateCreatePermissions), memoryUpload.single('resume'), candidateController.parseResume);

// Get discrete sources
router.get('/user/:userName', candidateController.getCandidatesByPulledBy);
router.get('/duplicate-check', authorizeAny(candidateCreatePermissions), candidateController.checkDuplicateCandidate);
router.get('/sources', candidateController.getCandidateSources);
router.get('/skills/distinct', candidateController.getDistinctCandidateSkills);
router.post('/sources', authorizeAny(candidateCreatePermissions), candidateController.addCandidateSource);
router.delete('/sources/:id', authorizeAny(['ta.candidate.manage.assigned', 'ta.candidate.manage.all', 'ta.delete', 'ta.candidate.edit']), candidateController.deleteCandidateSource);

// CRUD operations
router.get('/global/public-applications/search', authorizeAny(candidateViewPermissions), candidateController.globalSearchPublicApplications);
router.get('/global/search', authorizeAny(candidateViewPermissions), candidateController.globalSearchCandidates);
router.post('/', authorizeAny(candidateCreatePermissions), candidateController.createCandidate);
router.post('/bulk-delete', authorizeAny([...candidateEditPermissions, 'ta.delete']), candidateController.bulkDeleteCandidates);
router.get('/:hiringRequestId/card-filters', candidateController.getCandidateCardFilters);
router.get('/:hiringRequestId/round-summary', candidateController.getCandidateRoundSummary);
router.get('/:hiringRequestId/interview-details', candidateController.getCandidateInterviewDetails);
router.get('/:hiringRequestId', candidateController.getCandidatesByHiringRequest);
router.get('/shortlisted/:hiringRequestId', candidateController.getShortlistedCandidates);
router.get('/candidate/:id/details', candidateController.getCandidateDetailsById);
router.get('/candidate/:id', candidateController.getCandidateById);
router.put('/:id', authorizeAny(candidateEditPermissions), candidateController.updateCandidate);
router.delete('/:id', authorizeAny([...candidateEditPermissions, 'ta.delete']), candidateController.deleteCandidate);

// Status update
router.patch('/:id/status', authorizeAny(candidateEditPermissions), candidateController.updateCandidateStatus);
router.patch('/:id/remark', authorizeAny(candidateEditPermissions), candidateController.updateCandidateRemark);
router.patch('/:id/internal-remark', authorizeAny(candidateEditPermissions), candidateController.updateCandidateInternalRemark);
router.patch('/:id/decision', authorizeAny(candidateDecisionPermissions), candidateController.updateCandidateDecision);
router.patch('/:id/phase2-decision', authorizeAny(candidateDecisionPermissions), candidateController.updatePhase2Decision);
router.patch('/:id/move-back-phase', authorizeAny(candidateEditPermissions), candidateController.moveCandidateToPreviousPhase);
router.patch('/:id/phase3-decision', authorizeAny(candidateDecisionPermissions), candidateController.updatePhase3Decision);
router.post('/:id/transfer-to-onboarding', authorizeAny(candidateTransferPermissions), candidateController.transferToOnboarding);

// Share with Client (Phase 2 Only)
const {
    shareCandidateAttachmentUpload,
    shareCandidateWithClient
} = require('../controllers/taMailController/shareCandidateController');
router.post(
    '/:id/share-with-client',
    authorizeAny([...candidateEditPermissions, 'ta.mass_mail', 'ta.candidate.manage.assigned', 'ta.candidate.manage.all']),
    shareCandidateAttachmentUpload.array('attachments', 10),
    shareCandidateWithClient
);

// Current User's Scheduled Interviews
router.get('/my/interviews', authorizeAny(['ta.interview.evaluate', 'ta.candidate.manage.assigned', 'ta.candidate.manage.all']), candidateController.getMyScheduledInterviews);

// Bulk Candidate Actions (must be before /:id routes)
router.post('/bulk-decision', authorizeAny(candidateDecisionPermissions), candidateController.bulkUpdateDecision);
router.post('/bulk-schedule-interview', authorizeAny(interviewSchedulingPermissions), candidateController.bulkScheduleInterview);

// Interview Rounds
router.post('/:id/rounds', authorizeAny(interviewSchedulingPermissions), candidateController.addInterviewRound);
router.put('/:id/rounds/:roundId', authorizeAny(interviewSchedulingPermissions), candidateController.updateInterviewRound);
router.delete('/:id/rounds/:roundId', authorizeAny(interviewSchedulingPermissions), candidateController.deleteInterviewRound);
router.patch('/:id/rounds/:roundId/evaluate', candidateController.evaluateInterviewRound);
router.post('/:id/rounds/:roundId/send-mail', authorizeAny(interviewSchedulingPermissions), candidateController.sendInterviewRoundEmail);
router.get('/:id/rounds/:roundId/mail-preview', candidateController.previewInterviewRoundEmail);
router.post('/:id/rounds/:roundId/mail-preview', candidateController.previewInterviewRoundEmail);

// Skill Ratings
router.put('/:id/skill-ratings', authorizeAny(candidateEditPermissions), candidateController.updateSkillRatings);
router.post('/:id/skill-ratings', authorizeAny(candidateEditPermissions), candidateController.addSkillRating);
router.delete('/:id/skill-ratings/:skillId', authorizeAny(candidateEditPermissions), candidateController.deleteSkillRating);

module.exports = router;
