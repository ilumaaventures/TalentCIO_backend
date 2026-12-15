const { uploadBufferToCloudinary } = require('../../../config/cloudinary');
const SequenceCounter = require('../../workflow/sequenceCounter.model');
const AtsCandidate = require('../models/atsCandidate.model');
const LegacyCandidate = require('../../talent-acquisition/model/candidate.model');
const AtsPosition = require('../models/atsPosition.model');
const AtsPositionAssignment = require('../models/atsPositionAssignment.model');
const { extractTextFromBuffer, computeContentHash, normalizePhoneDigits } = require('../utils/documentTextExtractor');
const { extractCandidateFieldsFromResume, screenCandidateAgainstPosition } = require('../services/resumeScreeningAi.service');
const { checkCandidateDuplicates } = require('../services/duplicateDetection.service');
const { sendRequisitionResumeAddedEmail } = require('../services/recruitmentNotification.service');
const { recordAtsActivity } = require('../utils/atsAudit');

const preCheckDuplicate = async (req, res) => {
    try {
        const { positionId, email, phone, resumeContentHash } = req.body || {};
        const result = await checkCandidateDuplicates({
            companyId: req.companyId,
            positionId,
            email,
            phone,
            resumeContentHash
        });
        return res.json(result);
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Duplicate check failed' });
    }
};

const uploadResumesToPosition = async (req, res) => {
    try {
        const position = req.atsPosition;
        const actor = req.atsActor;
        const files = req.files && req.files.length ? req.files : (req.file ? [req.file] : []);

        if (!files.length) {
            return res.status(400).json({ message: 'Please attach at least one resume file (PDF, DOC, DOCX)' });
        }

        const allowDuplicateOverride = String(req.body?.allowDuplicateOverride || 'false') === 'true';
        const overrideReason = String(req.body?.overrideReason || '').trim();
        const canOverrideCrossPosition = ['super_admin', 'recruitment_manager', 'position_owner'].includes(actor.atsRole) || req.isPositionOwner;

        let overrides = {};
        if (req.body?.metadata) {
            try {
                overrides = typeof req.body.metadata === 'string' ? JSON.parse(req.body.metadata) : req.body.metadata;
            } catch {
                overrides = {};
            }
        }

        const createdCandidates = [];
        const skippedDuplicates = [];
        const errors = [];

        for (let idx = 0; idx < files.length; idx += 1) {
            const file = files[idx];
            const meta = (Array.isArray(overrides) ? overrides[idx] : (files.length === 1 ? overrides : null)) || {};

            try {
                const rawText = await extractTextFromBuffer(file.buffer, file.originalname, file.mimetype);
                const contentHash = computeContentHash(rawText, file.buffer);
                const extracted = extractCandidateFieldsFromResume(rawText, file.originalname);

                const finalName = String(meta.candidateName || extracted.candidateName || 'Candidate').trim();
                const finalEmail = String(meta.email || extracted.email || '').trim().toLowerCase();
                const finalPhone = String(meta.phone || extracted.phone || '').trim();
                const normalizedMobile = normalizePhoneDigits(finalPhone);

                if (!finalEmail) {
                    errors.push({
                        fileName: file.originalname,
                        reason: 'Could not detect candidate email from resume. Please provide an email address.'
                    });
                    continue;
                }

                // Duplicate detection across email, phone, and resume content hash
                const dupCheck = await checkCandidateDuplicates({
                    companyId: req.companyId,
                    positionId: position._id,
                    email: finalEmail,
                    phone: finalPhone,
                    resumeContentHash: contentHash
                });

                // Prevent accidental duplicates on same position, or across positions unless explicitly overridden by authorized user
                if (dupCheck.samePositionDuplicate) {
                    await recordAtsActivity({
                        companyId: req.companyId,
                        positionId: position._id,
                        action: 'DUPLICATE_SUBMISSION_BLOCKED',
                        description: `Blocked duplicate submission of ${finalName} (${finalEmail}) for ${position.positionCode}`,
                        actor,
                        metadata: { fileName: file.originalname, matches: dupCheck.matches.slice(0, 3) }
                    });
                    skippedDuplicates.push({
                        fileName: file.originalname,
                        candidateName: finalName,
                        email: finalEmail,
                        reason: 'Candidate already submitted for this exact position',
                        matches: dupCheck.matches
                    });
                    continue;
                }

                if (dupCheck.isDuplicate && (!allowDuplicateOverride || !canOverrideCrossPosition)) {
                    await recordAtsActivity({
                        companyId: req.companyId,
                        positionId: position._id,
                        action: 'DUPLICATE_SUBMISSION_ALERTED',
                        description: `Alerted duplicate candidate ${finalName} (${finalEmail}) already submitted on another position or by another vendor`,
                        actor,
                        metadata: { fileName: file.originalname, matches: dupCheck.matches.slice(0, 3) }
                    });
                    skippedDuplicates.push({
                        fileName: file.originalname,
                        candidateName: finalName,
                        email: finalEmail,
                        reason: 'Candidate already exists on another position or was submitted by another vendor',
                        matches: dupCheck.matches
                    });
                    continue;
                }

                const resumeUrl = await uploadBufferToCloudinary(file.buffer, file.originalname, 'ats_resumes');
                const seq = await SequenceCounter.getNextSequence(req.companyId, 'ATS_CANDIDATE');
                const candidateCode = `CND-${String(seq).padStart(4, '0')}`;

                const submittedByType = actor.isVendor
                    ? (actor.roleType === 'internal_recruiter' ? 'internal_recruiter' : 'external_vendor')
                    : (req.isPositionOwner ? 'position_owner' : (actor.atsRole === 'super_admin' ? 'admin' : 'internal_recruiter'));

                const candidate = new AtsCandidate({
                    companyId: req.companyId,
                    positionId: position._id,
                    candidateCode,
                    candidateName: finalName,
                    email: finalEmail,
                    phone: finalPhone,
                    normalizedMobile,
                    totalExperience: meta.totalExperience !== undefined ? Number(meta.totalExperience) : extracted.totalExperience,
                    relevantExperience: meta.relevantExperience !== undefined ? Number(meta.relevantExperience) : extracted.relevantExperience,
                    currentCompany: meta.currentCompany || extracted.currentCompany,
                    currentCTC: meta.currentCTC || extracted.currentCTC,
                    expectedCTC: meta.expectedCTC || extracted.expectedCTC,
                    primarySkills: Array.isArray(meta.primarySkills) && meta.primarySkills.length ? meta.primarySkills : extracted.primarySkills,
                    secondarySkills: extracted.secondarySkills,
                    education: meta.education || extracted.education,
                    currentLocation: meta.currentLocation || extracted.currentLocation,
                    preferredLocation: meta.preferredLocation || extracted.preferredLocation,
                    noticePeriod: meta.noticePeriod || extracted.noticePeriod,
                    availabilityLabel: meta.availabilityLabel || meta.noticePeriod || extracted.availabilityLabel,
                    resumeUrl,
                    resumeFileName: file.originalname,
                    resumeMimeType: file.mimetype,
                    resumeSizeBytes: file.size || file.buffer.length,
                    resumeRawText: rawText,
                    resumeContentHash: contentHash,
                    submittedByType,
                    source: meta.source || 'Smart Recruitment',
                    submittedByUserId: actor.userId || null,
                    submittedByVendorId: actor.vendorAccessId || null,
                    submittedByName: actor.name,
                    submittedByCode: actor.code || '',
                    submittedByOrg: actor.organizationName || '',
                    assignmentId: req.atsAssignment?._id || null,
                    submittedAt: new Date(),
                    atsStatus: 'Resume Received',
                    statusHistory: [{
                        status: 'Resume Received',
                        previousStatus: '',
                        changedByName: actor.name,
                        changedByRole: actor.atsRole,
                        changedByUserId: actor.userId || null,
                        changedByVendorId: actor.vendorAccessId || null,
                        comment: `Resume uploaded (${file.originalname})`,
                        changedAt: new Date()
                    }],
                    duplicateFlags: {
                        wasDuplicateDetected: dupCheck.isDuplicate,
                        matchedAcrossPositions: dupCheck.crossPositionDuplicate,
                        matchedOtherVendor: dupCheck.crossVendorDuplicate,
                        matchedCandidateIds: dupCheck.matchedCandidateIds,
                        overrideReason: dupCheck.isDuplicate ? overrideReason : ''
                    }
                });

                // Optional auto AI screening on upload
                if (position.aiScreeningSettings?.autoScreenOnUpload !== false) {
                    candidate.aiScreening = await screenCandidateAgainstPosition({
                        companyId: req.companyId,
                        candidate,
                        position
                    });
                }

                await candidate.save();

                if (position.sourceHiringRequestId) {
                    const dupFilter = [
                        ...(finalEmail && !finalEmail.endsWith('@placeholder.local') ? [{ email: finalEmail }] : []),
                        ...(finalPhone ? [{ mobile: finalPhone }] : [])
                    ];
                    let legacyCand = dupFilter.length
                        ? await LegacyCandidate.findOne({
                            companyId: req.companyId,
                            hiringRequestId: position.sourceHiringRequestId,
                            isDeleted: { $ne: true },
                            $or: dupFilter
                        }).select('_id')
                        : null;
                    if (!legacyCand) {
                        legacyCand = await LegacyCandidate.create({
                            companyId: req.companyId,
                            submittedByCompanyId: req.companyId,
                            hiringRequestId: position.sourceHiringRequestId,
                            uploadedBy: actor.userId || position.positionOwnerId,
                            candidateName: candidate.candidateName,
                            email: finalEmail,
                            mobile: finalPhone,
                            source: 'Smart Recruitment',
                            totalExperience: candidate.totalExperience || 0,
                            relevantExperience: candidate.relevantExperience || 0,
                            qualification: candidate.education || '',
                            currentCompany: candidate.currentCompany || '',
                            currentLocation: candidate.currentLocation || '',
                            preferredLocation: candidate.preferredLocation || '',
                            resumeUrl: candidate.resumeUrl || '',
                            mustHaveSkills: (candidate.primarySkills || []).map((s) => ({ skill: s })),
                            status: 'Total Sourced',
                            decision: 'None'
                        });
                    }
                    candidate.sourceTaCandidateId = legacyCand._id;
                    await candidate.save();
                }

                createdCandidates.push(candidate);

                await recordAtsActivity({
                    companyId: req.companyId,
                    positionId: position._id,
                    candidateId: candidate._id,
                    action: 'RESUME_SUBMITTED',
                    description: `${actor.name} submitted ${candidate.candidateName} (${candidate.candidateCode}) for ${position.positionCode}`,
                    actor,
                    metadata: { fileName: file.originalname, matchScore: candidate.aiScreening?.matchScore || 0 }
                });
            } catch (fileErr) {
                errors.push({ fileName: file.originalname, reason: fileErr.message });
            }
        }

        if (createdCandidates.length && req.atsAssignment) {
            await AtsPositionAssignment.updateOne(
                { _id: req.atsAssignment._id },
                { $inc: { submissionCount: createdCandidates.length }, $set: { lastSubmittedAt: new Date() } }
            );
        }

        if (createdCandidates.length) {
            await sendRequisitionResumeAddedEmail({
                companyId: req.companyId,
                requisitionTitle: position.title,
                requisitionCode: position.positionCode,
                notificationSettings: position.resumeNotificationSettings,
                count: createdCandidates.length,
                uploadedByName: actor.name || 'Recruiter',
                link: `/recruitment/positions/${position._id}/review`
            });
        }

        return res.status(createdCandidates.length ? 201 : 400).json({
            submittedCount: createdCandidates.length,
            duplicateCount: skippedDuplicates.length,
            errorCount: errors.length,
            candidates: createdCandidates,
            duplicates: skippedDuplicates,
            errors
        });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to upload resumes' });
    }
};

const listResumes = async (req, res) => {
    try {
        const actor = req.atsActor;
        const { positionId, atsStatus, reviewDecision, search, page = 1, limit = 50 } = req.query;

        const filter = { companyId: req.companyId };
        if (positionId) filter.positionId = positionId;
        if (atsStatus && atsStatus !== 'All') filter.atsStatus = atsStatus;
        if (reviewDecision && reviewDecision !== 'All') filter.reviewDecision = reviewDecision;

        const isFullScope = ['super_admin', 'recruitment_manager'].includes(actor.atsRole);
        if (!isFullScope) {
            if (actor.isVendor) {
                // Vendors track ONLY their own submissions
                filter.submittedByVendorId = actor.vendorAccessId;
            } else {
                const ownedPositions = await AtsPosition.find({ companyId: req.companyId, positionOwnerId: actor.userId }).select('_id').lean();
                const ownedIds = ownedPositions.map((p) => p._id);
                filter.$or = [
                    { positionId: { $in: ownedIds } },
                    { submittedByUserId: actor.userId }
                ];
            }
        }

        if (search) {
            const safe = String(search).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const searchOr = [
                { candidateName: { $regex: safe, $options: 'i' } },
                { email: { $regex: safe, $options: 'i' } },
                { primarySkills: { $regex: safe, $options: 'i' } },
                { submittedByName: { $regex: safe, $options: 'i' } }
            ];
            if (filter.$or) {
                const accessOr = filter.$or;
                delete filter.$or;
                filter.$and = [{ $or: accessOr }, { $or: searchOr }];
            } else {
                filter.$or = searchOr;
            }
        }

        const pageNum = Math.max(1, Number(page) || 1);
        const pageSize = Math.min(100, Math.max(1, Number(limit) || 50));

        const [candidates, total] = await Promise.all([
            AtsCandidate.find(filter)
                .select('-resumeRawText')
                .populate('positionId', 'title positionCode status clientName')
                .sort({ submittedAt: -1 })
                .skip((pageNum - 1) * pageSize)
                .limit(pageSize)
                .lean(),
            AtsCandidate.countDocuments(filter)
        ]);

        // Hide AI scores from vendors unless explicitly enabled on their permissions
        const sanitized = candidates.map((c) => {
            if (actor.isVendor && !actor.permissions?.canViewAiScore) {
                const { aiScreening, ...rest } = c;
                return rest;
            }
            return c;
        });

        return res.json({ candidates: sanitized, total, page: pageNum, limit: pageSize });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to fetch resume submissions' });
    }
};

module.exports = {
    preCheckDuplicate,
    uploadResumesToPosition,
    listResumes
};
