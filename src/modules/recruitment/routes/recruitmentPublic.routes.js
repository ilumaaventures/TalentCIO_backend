const express = require('express');
const axios = require('axios');
const router = express.Router();

const AtsPosition = require('../models/atsPosition.model');
const AtsClientSubmission = require('../models/atsClientSubmission.model');
const AtsCandidate = require('../models/atsCandidate.model');
const { getClientSubmissionByToken, submitClientFeedback } = require('../controllers/clientSubmission.controller');

// Publicly published jobs (Resource Gateway or Internal Opportunity Board)
router.get('/jobs', async (req, res) => {
    try {
        const { channel = 'resourceGateway', companyId } = req.query;
        const filter = { status: 'Active' };
        if (channel === 'resourceGateway') {
            filter['publishing.resourceGateway'] = true;
        } else if (channel === 'internal') {
            filter['publishing.internal'] = true;
        } else {
            filter.$or = [{ 'publishing.resourceGateway': true }, { 'publishing.internal': true }];
        }
        if (companyId) filter.companyId = companyId;

        const jobs = await AtsPosition.find(filter)
            .select('positionCode title department clientName requiredSkills niceToHaveSkills experienceMin experienceMax experienceText location workMode employmentType salaryBudget openPositions jobDescription educationalRequirements additionalRequirements publishing publishedAt companyId')
            .populate('companyId', 'name subdomain settings.logo')
            .sort({ publishedAt: -1, createdAt: -1 })
            .limit(100)
            .lean();

        return res.json({ jobs });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to load published recruitment positions' });
    }
});

router.get('/jobs/:id', async (req, res) => {
    try {
        const job = await AtsPosition.findOne({ _id: req.params.id, status: 'Active' })
            .select('-jdSource.rawText')
            .populate('companyId', 'name subdomain settings.logo')
            .lean();

        if (!job) {
            return res.status(404).json({ message: 'Published job not found' });
        }
        return res.json({ job });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to load job' });
    }
});

// Tokenized Client Portal Submission Review Endpoints
router.get('/client-submissions/:token', getClientSubmissionByToken);
router.post('/client-submissions/:token/candidates/:candidateId/feedback', submitClientFeedback);

router.get('/client-submissions/:token/candidates/:candidateId/resume', async (req, res) => {
    try {
        const { token, candidateId } = req.params;
        const submission = await AtsClientSubmission.findOne({ portalAccessToken: token }).lean();
        if (!submission) return res.status(404).json({ message: 'Submission link not found' });

        const entry = (submission.candidates || []).find((c) => String(c.candidateId) === String(candidateId));
        if (!entry) return res.status(404).json({ message: 'Candidate not found in submission' });

        const cand = await AtsCandidate.findById(candidateId).select('resumeUrl resumeFileName resumeMimeType').lean();
        const url = cand?.resumeUrl || entry.resumeUrl;
        if (!url) return res.status(404).json({ message: 'Resume not available' });

        const resp = await axios.get(url, { responseType: 'arraybuffer', timeout: 20000 });
        const ext = String(cand?.resumeFileName || entry.resumeFileName || url).split('.').pop().toLowerCase();
        let contentType = cand?.resumeMimeType || resp.headers['content-type'] || 'application/octet-stream';
        if (ext === 'pdf') contentType = 'application/pdf';
        else if (ext === 'docx') contentType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
        else if (ext === 'doc') contentType = 'application/msword';

        res.setHeader('Content-Type', contentType);
        res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(cand?.resumeFileName || 'resume.pdf')}"`);
        return res.send(Buffer.from(resp.data));
    } catch (error) {
        return res.status(502).json({ message: 'Unable to load candidate resume' });
    }
});

module.exports = router;
