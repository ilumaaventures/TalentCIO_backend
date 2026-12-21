const Candidate = require('../model/candidate.model');
const { HiringRequest } = require('../model/hiringRequest.model');
const { parseCV } = require('../utils/cvParser');
const { isDynamicHiringRequest } = require('../utils/phaseTemplateUtils');
const { TA_CAPABILITIES, ensureCandidateCapability, canAccessHiringRequestForCapability } = require('../utils/candidateAccess');
const { extractPublicIdFromUrl } = require('../../../utils/cloudinaryHelper');

// Upload resume to Cloudinary
const uploadResume = async (req, res) => {
    try {
        const { hiringRequestId } = req.params;

        console.log('📤 Upload resume request for hiring request:', hiringRequestId);

        // Verify hiring request exists (either directly owned or shared with this tenant)
        const hiringRequest = await HiringRequest.findOne({
            _id: hiringRequestId,
            $or: [
                { companyId: req.companyId },
                { 'sharedTenants.companyId': req.companyId }
            ]
        });
        if (!hiringRequest) {
            return res.status(404).json({ message: 'Hiring request not found' });
        }

        const isOwner = String(hiringRequest.companyId) === String(req.companyId);
        if (!isOwner) {
            const shareEntry = (hiringRequest.sharedTenants || []).find(
                st => String(st.companyId) === String(req.companyId)
            );
            if (!shareEntry || ['Pending', 'Rejected'].includes(shareEntry.status)) {
                return res.status(403).json({ message: 'Forbidden: Shared requisition access is not active' });
            }
            if (shareEntry.accessLevel === 'view_only') {
                return res.status(403).json({
                    message: 'This shared requisition is configured as View Only. Uploading resumes is disabled.'
                });
            }
        }
        const canManageHiringRequest = await canAccessHiringRequestForCapability(hiringRequest, req.user, TA_CAPABILITIES.EDIT, req.companyId);
        if (!canManageHiringRequest) {
            return res.status(403).json({ message: 'Forbidden: You do not have permission to upload candidates for this requisition' });
        }
        const isDynamicRequest = isDynamicHiringRequest(hiringRequest);

        // Check if file is uploaded
        if (!req.file) {
            console.log('❌ No file in request');
            return res.status(400).json({ message: 'No file uploaded' });
        }

        console.log('📄 File received:', {
            originalname: req.file.originalname,
            mimetype: req.file.mimetype,
            size: req.file.size,
            path: req.file.path
        });

        // File is already uploaded to Cloudinary by multer middleware
        // req.file.path contains the Cloudinary URL
        const resumeUrl = req.file.path;

        // Extract public_id from the Cloudinary URL
        const resumePublicId = extractPublicIdFromUrl(resumeUrl);

        console.log('✅ Resume uploaded successfully to Cloudinary');
        console.log('📎 Public ID:', resumePublicId);
        console.log('📎 Resume URL:', resumeUrl);

        res.status(200).json({
            message: 'Resume uploaded successfully',
            resumeUrl: resumeUrl,
            resumePublicId: resumePublicId
        });

    } catch (error) {
        console.error('❌ Error uploading resume:', error);
        res.status(500).json({ message: 'Server error', error: error.message });
    }
};

// Parse resume without saving to DB
const parseResume = async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ message: 'No resume file uploaded' });
        }

        const fileBuffer = req.file.buffer;
        const fileType = req.file.mimetype;

        const parsedData = await parseCV(fileBuffer, fileType);

        res.status(200).json({
            message: 'Resume parsed successfully',
            data: parsedData
        });

    } catch (error) {
        console.error('Error parsing resume:', error);
        res.status(500).json({ message: 'Failed to parse resume', error: error.message });
    }
};

// Upload secondary / logo resume for a Relevant ('Interested') candidate
const uploadLogoResume = async (req, res) => {
    try {
        const { id } = req.params;
        if (!req.file) {
            return res.status(400).json({ message: 'No file uploaded' });
        }

        const candidate = await Candidate.findOne({ _id: id, isDeleted: { $ne: true } });
        if (!candidate) {
            return res.status(404).json({ message: 'Candidate not found' });
        }

        const { hasAccess: canEdit } = await ensureCandidateCapability(candidate, req.companyId, req.user, TA_CAPABILITIES.EDIT);
        if (!canEdit) {
            return res.status(403).json({ message: 'Forbidden: You do not have permission to update this candidate' });
        }

        if (candidate.status !== 'Interested') {
            return res.status(400).json({ message: 'Logo resume can only be uploaded for Relevant candidates.' });
        }

        const logoResumeUrl = req.file.path;
        const logoResumePublicId = extractPublicIdFromUrl(logoResumeUrl);

        candidate.logoResumeUrl = logoResumeUrl;
        candidate.logoResumePublicId = logoResumePublicId;
        candidate.logoResumeUploadedBy = req.user?._id || null;
        candidate.logoResumeUploadedAt = new Date();
        await candidate.save();

        return res.status(200).json({
            message: 'Logo resume uploaded successfully',
            candidateId: candidate._id,
            logoResumeUrl,
            logoResumePublicId,
            logoResumeUploadedAt: candidate.logoResumeUploadedAt
        });
    } catch (error) {
        console.error('Error uploading logo resume:', error);
        return res.status(500).json({ message: 'Server error', error: error.message });
    }
};

// Delete secondary / logo resume for a candidate
const deleteLogoResume = async (req, res) => {
    try {
        const { id } = req.params;
        const candidate = await Candidate.findOne({ _id: id, isDeleted: { $ne: true } });
        if (!candidate) {
            return res.status(404).json({ message: 'Candidate not found' });
        }

        const { hasAccess: canEdit } = await ensureCandidateCapability(candidate, req.companyId, req.user, TA_CAPABILITIES.EDIT);
        if (!canEdit) {
            return res.status(403).json({ message: 'Forbidden: You do not have permission to update this candidate' });
        }

        candidate.logoResumeUrl = '';
        candidate.logoResumePublicId = '';
        candidate.logoResumeUploadedBy = null;
        candidate.logoResumeUploadedAt = null;
        await candidate.save();

        return res.status(200).json({
            message: 'Logo resume deleted successfully',
            candidateId: candidate._id
        });
    } catch (error) {
        console.error('Error deleting logo resume:', error);
        return res.status(500).json({ message: 'Server error', error: error.message });
    }
};

module.exports = {
    uploadResume,
    parseResume,
    uploadLogoResume,
    deleteLogoResume
};
