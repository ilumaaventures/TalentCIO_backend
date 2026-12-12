const express = require('express');
const router = express.Router();

const { authLimiter } = require('../../../common/middleware/rateLimitMiddleware');
const { createDocUploadMiddleware } = require('../utils/documentTextExtractor');
const {
    protectRecruitment,
    requireAtsRoles,
    loadAccessiblePosition
} = require('../middleware/recruitmentAuth.middleware');

const authCtrl = require('../controllers/recruitmentAuth.controller');
const posCtrl = require('../controllers/position.controller');
const assignCtrl = require('../controllers/assignment.controller');
const resumeCtrl = require('../controllers/resume.controller');
const reviewCtrl = require('../controllers/review.controller');
const bucketCtrl = require('../controllers/bucket.controller');
const clientSubCtrl = require('../controllers/clientSubmission.controller');
const analyticsCtrl = require('../controllers/analytics.controller');

const uploadSingleDoc = createDocUploadMiddleware(1);
const uploadMultiResumes = createDocUploadMiddleware(20);

// ── Public-within-tenant Auth for External Vendors / Temporary Recruiters ──
router.post('/auth/login', authLimiter, authCtrl.vendorLogin);

// All subsequent routes require either a valid TalentCIO User JWT or AtsVendorAccess JWT
router.use(protectRecruitment);

router.get('/auth/me', authCtrl.getRecruitmentMe);
router.post('/auth/change-password', authCtrl.changeVendorPassword);

// ── Workspace Lookups & Integration Settings ──
router.get('/lookups', posCtrl.getWorkspaceLookups);
router.get('/integrations/settings', requireAtsRoles('super_admin', 'recruitment_manager', 'position_owner'), posCtrl.getIntegrationSettings);
router.put('/integrations/settings', requireAtsRoles('super_admin', 'recruitment_manager'), posCtrl.updateIntegrationSettings);

// ── Analytics & Activity ──
router.get('/analytics', requireAtsRoles('super_admin', 'recruitment_manager', 'position_owner'), analyticsCtrl.getRecruitmentAnalytics);

// ── Recruiter & Vendor Access Management ──
router.get('/vendors', requireAtsRoles('super_admin', 'recruitment_manager', 'position_owner'), assignCtrl.listVendorAccesses);
router.post('/vendors', requireAtsRoles('super_admin', 'recruitment_manager', 'position_owner'), assignCtrl.createVendorOrRecruiterAccess);
router.put('/vendors/:id', requireAtsRoles('super_admin', 'recruitment_manager', 'position_owner'), assignCtrl.updateVendorAccess);
router.post('/vendors/:id/regenerate-credentials', requireAtsRoles('super_admin', 'recruitment_manager', 'position_owner'), assignCtrl.regenerateVendorCredentials);

// ── Job Positions & JD Parsing / Publishing ──
router.get('/current-requisitions', posCtrl.getCurrentActiveRequisitions);
router.post('/import-requisition/:hiringRequestId', requireAtsRoles('super_admin', 'recruitment_manager', 'position_owner', 'internal_recruiter'), posCtrl.importHiringRequestToAts);
router.post('/positions/parse-jd', requireAtsRoles('super_admin', 'recruitment_manager', 'position_owner', 'internal_recruiter'), uploadSingleDoc.single('jdFile'), posCtrl.parseJdFile);
router.get('/positions', posCtrl.listPositions);
router.post('/positions', requireAtsRoles('super_admin', 'recruitment_manager', 'position_owner', 'internal_recruiter'), posCtrl.createPosition);
router.get('/positions/:id', loadAccessiblePosition(), posCtrl.getPosition);
router.put('/positions/:id', loadAccessiblePosition({ requireOwnerOrManager: true }), posCtrl.updatePosition);
router.patch('/positions/:id/publish', loadAccessiblePosition({ requireOwnerOrManager: true }), posCtrl.publishPosition);
router.delete('/positions/:id', loadAccessiblePosition({ requireOwnerOrManager: true }), posCtrl.deletePosition);

// ── Position Recruiter & Vendor Assignments ──
router.get('/positions/:positionId/assignments', loadAccessiblePosition(), assignCtrl.listPositionAssignments);
router.post('/positions/:positionId/assignments', loadAccessiblePosition({ requireOwnerOrManager: true }), assignCtrl.assignToPosition);
router.delete('/positions/:positionId/assignments/:assignmentId', loadAccessiblePosition({ requireOwnerOrManager: true }), assignCtrl.removePositionAssignment);

// ── Resume Submission & Duplicate Detection ──
router.post('/resumes/duplicate-check', resumeCtrl.preCheckDuplicate);
router.get('/resumes', resumeCtrl.listResumes);
router.post('/positions/:positionId/resumes', loadAccessiblePosition(), uploadMultiResumes.array('resumes', 20), resumeCtrl.uploadResumesToPosition);

// ── Smart Split-Screen Review & AI Screening ──
router.get('/positions/:positionId/review-queue', loadAccessiblePosition(), reviewCtrl.getReviewQueue);
router.post('/positions/:positionId/ai-screen', loadAccessiblePosition({ requireOwnerOrManager: true }), reviewCtrl.runAiScreeningForPosition);
router.post('/positions/:positionId/bulk-review-action', loadAccessiblePosition({ requireOwnerOrManager: true }), reviewCtrl.bulkReviewAction);
router.patch('/candidates/:candidateId/review-action', reviewCtrl.applyReviewAction);
router.post('/candidates/:candidateId/comments', reviewCtrl.addCandidateComment);
router.put('/candidates/:candidateId', reviewCtrl.updateCandidateDetails);
router.patch('/candidates/:candidateId/pipeline-status', analyticsCtrl.updateCandidatePipelineStatus);
router.get('/candidates/:candidateId/resume-preview', reviewCtrl.proxyCandidateResume);

// ── Approved Candidate Buckets ──
router.get('/buckets', requireAtsRoles('super_admin', 'recruitment_manager', 'position_owner'), bucketCtrl.listBuckets);
router.get('/positions/:positionId/bucket', loadAccessiblePosition({ requireOwnerOrManager: true }), bucketCtrl.getPositionBucket);
router.post('/positions/:positionId/bucket/bulk-action', loadAccessiblePosition({ requireOwnerOrManager: true }), bucketCtrl.bulkBucketAction);

// ── Send to Client & Submission History ──
router.post('/positions/:positionId/send-to-client/prepare', loadAccessiblePosition({ requireOwnerOrManager: true }), clientSubCtrl.prepareClientSubmission);
router.post('/positions/:positionId/send-to-client', loadAccessiblePosition({ requireOwnerOrManager: true }), clientSubCtrl.sendToClient);
router.get('/client-submissions', requireAtsRoles('super_admin'), clientSubCtrl.listClientSubmissions);
router.get('/client-submissions/:submissionId/bundle/:bundleType', requireAtsRoles('super_admin', 'recruitment_manager', 'position_owner'), clientSubCtrl.downloadSubmissionBundle);

module.exports = router;
