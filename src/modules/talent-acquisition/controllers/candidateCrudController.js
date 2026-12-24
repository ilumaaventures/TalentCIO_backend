const Candidate = require('../model/candidate.model');
const AtsCandidate = require('../../recruitment/models/atsCandidate.model');

const extractAtsRejectionReason = (atsDoc) => {
    if (!atsDoc) return '';
    const comments = Array.isArray(atsDoc.reviewComments) ? atsDoc.reviewComments : [];
    for (let i = comments.length - 1; i >= 0; i -= 1) {
        const text = String(comments[i]?.text || '').trim();
        if (text) return text;
    }
    const history = Array.isArray(atsDoc.statusHistory) ? atsDoc.statusHistory : [];
    for (let i = history.length - 1; i >= 0; i -= 1) {
        if (history[i]?.status === 'Rejected' && String(history[i]?.comment || '').trim()) {
            return String(history[i].comment).trim();
        }
    }
    return '';
};
const { HiringRequest } = require('../model/hiringRequest.model');
const Company = require('../../company/company.model');
const OnboardingEmployee = require('../../onboarding/model/onboardingEmployee.model');
const mongoose = require('mongoose');
const { isDynamicHiringRequest } = require('../utils/phaseTemplateUtils');
const { sendRequisitionResumeAddedEmail } = require('../../recruitment/services/recruitmentNotification.service');
const {
    TA_CAPABILITIES,
    buildAccessibleCandidateQuery,
    canAccessHiringRequestForCapability,
    isInterviewerOnlyView,
    sanitizeCandidateForInterviewer
} = require('../utils/candidateAccess');
const {
    DUPLICATE_CANDIDATE_MESSAGE,
    CROSS_TENANT_DUPLICATE_MESSAGE,
    normalizeSkillList,
    normalizePhase2InterviewStatus,
    hasMeaningfulOfferValue,
    isCandidateOwnedByUser,
    canOverrideDuplicateCandidateOwnership,
    buildDuplicateCandidateMessage,
    getUserDisplayName,
    ensureCandidateCapability,
    hasMeaningfulStatus,
    toLegacySafeStatus,
    DEFAULT_LEGACY_CANDIDATE_STATUS,
    hasCandidateMovedToPhase2,
    hasRealResume,
    applyDynamicImportedStatus,
    isProfileSharedCandidate,
    canAccessHiringRequest,
    enrichCandidatesWithPublicProfiles,
    serializeCandidateForViewer,
    applyDateRangeFilterToCandidateQuery,
    parseBooleanQueryValue,
    buildLegacyCandidateListResponse,
    APPLICANT_REVIEW_SELECT,
    getCandidateHiringRequestForAccess,
    canViewCandidateDetailsPage,
    buildTenantSegregationFilter,
    findDuplicateCandidateForRequisition,
    getCandidateSubmitterCompanyId,
    buildRequisitionDuplicateAnalysis
} = require('../utils/candidateAccess');
const { handleCandidateShortlist, sendAutoScheduleNotifications } = require('./candidateDecisionController');

// Create new candidate or update existing if allowed
const createCandidate = async (req, res) => {
    try {
        const {
            hiringRequestId,
            resumeUrl,
            resumePublicId,
            candidateName,
            email,
            mobile,
            source,
            referralName,
            profilePulledBy,
            calledBy,
            rate,
            currentCTC,
            expectedCTC,
            profileShared,
            phase2Decision,
            phase2InterviewerFeedback,
            phase2InterviewStatus,
            inHandOffer,
            offerCompany,
            offerCTC,
            offerJoiningDate,
            preference,
            totalExperience,
            relevantExperience,
            qualification,
            currentCompany,
            pastExperience,
            currentLocation,
            preferredLocation,
            tatToJoin,
            noticePeriod,
            lastWorkingDay,
            status,
            remark,
            customRemark,
            mustHaveSkills,
            niceToHaveSkills,
            interviewRounds
        } = req.body;
        const normalizedMustHaveSkills = normalizeSkillList(mustHaveSkills);
        const normalizedNiceToHaveSkills = normalizeSkillList(niceToHaveSkills);

        const normalizedSource = String(source || '').trim();
        const normalizedReferralName = normalizedSource === 'Referral'
            ? String(referralName || '').trim()
            : '';
        const normalizedPhase2InterviewStatus = phase2InterviewStatus === undefined
            ? undefined
            : normalizePhase2InterviewStatus(phase2InterviewStatus);
        const shouldMarkProfileSharedForPhase2 = normalizedPhase2InterviewStatus && normalizedPhase2InterviewStatus !== 'None';
        const normalizedInHandOffer = Boolean(inHandOffer) ||
            hasMeaningfulOfferValue(offerCompany) ||
            hasMeaningfulOfferValue(offerCTC) ||
            hasMeaningfulOfferValue(offerJoiningDate);
        const allowOwnedDuplicateUpdate = Boolean(req.body.allowOwnedDuplicateUpdate);

        if (phase2InterviewStatus !== undefined && normalizedPhase2InterviewStatus === null) {
            return res.status(400).json({ message: 'Phase 2 Interview Status must be one of: Scheduled, Rejected, Shortlisted, Did not Turn up, Left in between, None' });
        }

        // Verify hiring request exists (either directly owned or shared with this tenant)
        const hiringRequest = await HiringRequest.findOne({
            _id: hiringRequestId,
            $or: [
                { companyId: req.companyId },
                { 'sharedTenants.companyId': req.companyId }
            ]
        }).lean();
        if (!hiringRequest) {
            return res.status(404).json({ message: 'Hiring request not found' });
        }

        const isOwner = String(hiringRequest.companyId) === String(req.companyId);
        if (!isOwner) {
            const shareEntry = (hiringRequest.sharedTenants || []).find(
                st => String(st.companyId) === String(req.companyId)
            );
            if (!shareEntry || ['Pending', 'Rejected'].includes(shareEntry.status)) {
                return res.status(403).json({
                    message: 'Shared requisition access is not active.'
                });
            }
            if (shareEntry.accessLevel === 'view_only') {
                return res.status(403).json({
                    message: 'This shared requisition is configured as View Only. Adding candidates is disabled.'
                });
            }
        }

        const targetCompanyId = hiringRequest.companyId;

        let candidate = null;
        let isSameTenantDuplicate = true;
        if (req.body._id && mongoose.Types.ObjectId.isValid(req.body._id)) {
            candidate = await Candidate.findOne({
                _id: req.body._id,
                hiringRequestId,
                companyId: targetCompanyId
            }).populate('uploadedBy', 'firstName lastName email');
            if (candidate) {
                isSameTenantDuplicate = getCandidateSubmitterCompanyId(candidate, targetCompanyId) === String(req.companyId);
            }
        }

        if (!candidate) {
            const dupResult = await findDuplicateCandidateForRequisition({
                hiringRequest,
                submitterCompanyId: req.companyId,
                email,
                mobile
            });
            candidate = dupResult.candidate;
            isSameTenantDuplicate = dupResult.isSameTenant;
        }

        const { isCandidateRoundAssignee } = require('../utils/taAccess');
        const isInterviewerForCandidate = candidate ? isCandidateRoundAssignee(candidate, req.user) : false;

        const canManageHiringRequest = await canAccessHiringRequestForCapability(hiringRequest, req.user, TA_CAPABILITIES.EDIT, req.companyId);
        if (!canManageHiringRequest && !isInterviewerForCandidate) {
            return res.status(403).json({ message: 'Forbidden: You do not have permission to add candidates to this requisition' });
        }

        const isDynamicRequest = isDynamicHiringRequest(hiringRequest);
        const normalizedLegacyStatus = isDynamicRequest
            ? ''
            : toLegacySafeStatus(hasMeaningfulStatus(status) ? status : DEFAULT_LEGACY_CANDIDATE_STATUS);

        if (candidate) {
            if (!isSameTenantDuplicate) {
                return res.status(409).json({
                    message: CROSS_TENANT_DUPLICATE_MESSAGE,
                    ownedByCurrentUser: false,
                    canAutoUpdate: false,
                    isCrossTenantDuplicate: true,
                    uploadedByName: ''
                });
            }

            const ownedByCurrentUser = isCandidateOwnedByUser(candidate, req.user?._id);
            const hasDuplicateOverrideAccess = canOverrideDuplicateCandidateOwnership(req.user);
            const canAutoUpdateExistingCandidate = allowOwnedDuplicateUpdate && (ownedByCurrentUser || hasDuplicateOverrideAccess || isInterviewerForCandidate);

            if (!canAutoUpdateExistingCandidate) {
                return res.status(409).json({
                    message: buildDuplicateCandidateMessage(candidate, req.user?._id, canAutoUpdateExistingCandidate),
                    ownedByCurrentUser,
                    canAutoUpdate: canAutoUpdateExistingCandidate,
                    uploadedByName: getUserDisplayName(candidate.uploadedBy)
                });
            }

            const { hasAccess } = await ensureCandidateCapability(
                candidate,
                req.companyId,
                req.user,
                TA_CAPABILITIES.EDIT,
                { hiringRequest }
            );
            if (!hasAccess) {
                return res.status(403).json({ message: 'Forbidden: You do not have permission to update this candidate' });
            }
            // Update mode
            console.log('🔄 Existing candidate found, updating fields...');

            const updatedFields = [];
            const compareAndUpdate = (field, newValue, label) => {
                if (newValue !== undefined && newValue !== null && newValue !== '' && candidate[field] !== newValue) {
                    candidate[field] = newValue;
                    updatedFields.push(label || field);
                }
            };
            const forceUpdateField = (field, newValue, label) => {
                if (candidate[field] !== newValue) {
                    candidate[field] = newValue;
                    updatedFields.push(label || field);
                }
            };

            if (canManageHiringRequest) {
                compareAndUpdate('candidateName', candidateName, 'Name');
                compareAndUpdate('source', normalizedSource, 'Source');
                if (candidate.referralName !== normalizedReferralName) {
                    candidate.referralName = normalizedReferralName;
                    updatedFields.push('Referral Name');
                }
                compareAndUpdate('profilePulledBy', profilePulledBy, 'Pulled By');
                compareAndUpdate('calledBy', calledBy, 'Called By');
                compareAndUpdate('rate', rate, 'Rate');
                compareAndUpdate('currentCTC', currentCTC, 'Current CTC');
                compareAndUpdate('expectedCTC', expectedCTC, 'Expected CTC');
                compareAndUpdate('inHandOffer', normalizedInHandOffer, 'Offer in Hand');
                compareAndUpdate('offerCompany', offerCompany, 'Offer Company');
                compareAndUpdate('offerCTC', offerCTC, 'Offer CTC');
                compareAndUpdate('offerJoiningDate', offerJoiningDate, 'Offer Joining Date');
                compareAndUpdate('totalExperience', totalExperience, 'Experience');
                compareAndUpdate('relevantExperience', relevantExperience, 'Relevant Experience');
                compareAndUpdate('qualification', qualification, 'Qualification');
                compareAndUpdate('currentCompany', currentCompany, 'Company');
                compareAndUpdate('currentLocation', currentLocation, 'Location');
                compareAndUpdate('preferredLocation', preferredLocation, 'Preferred Location');
                compareAndUpdate('tatToJoin', tatToJoin, 'TAT Join');
                compareAndUpdate('noticePeriod', noticePeriod, 'Notice Period');
                compareAndUpdate('lastWorkingDay', lastWorkingDay, 'DOJ/LWD');
                if (isDynamicRequest) {
                    const previousDynamicStatus = candidate.currentPhaseStatus || '';
                    const dynamicStatusApplied = applyDynamicImportedStatus(candidate, hiringRequest, status);
                    if (hasMeaningfulStatus(status) && !dynamicStatusApplied) {
                        return res.status(400).json({
                            message: `Status "${status}" is not valid for the current dynamic phase`
                        });
                    }
                    if (dynamicStatusApplied && previousDynamicStatus !== candidate.currentPhaseStatus) {
                        updatedFields.push('Status');
                    }
                } else {
                    compareAndUpdate('status', normalizedLegacyStatus, 'Status');
                }
                if (allowOwnedDuplicateUpdate) {
                    const importedDecision = String(req.body.decision || '').trim() || 'None';
                    forceUpdateField('decision', importedDecision, 'Decision');
                    // Only force-set profileShared when the import column explicitly provided a value.
                    // When blank (profileShared=false from no phase2 data), only upgrade to true, never downgrade.
                    if (profileShared === true) {
                        forceUpdateField('profileShared', true, 'Profile Shared');
                    } else if (profileShared === false && req.body._explicitProfileShared === true) {
                        // Explicit No from column — allow downgrade
                        forceUpdateField('profileShared', false, 'Profile Shared');
                    }
                } else {
                    const phase1Locked = hasCandidateMovedToPhase2(candidate);
                    if (!phase1Locked) {
                        compareAndUpdate('decision', req.body.decision, 'Decision');
                    }
                    if (!phase1Locked || profileShared !== false) {
                        compareAndUpdate('profileShared', profileShared, 'Profile Shared');
                    }
                }
                // Only force-update phase2Decision when import has a real value (not undefined = no data)
                if (allowOwnedDuplicateUpdate && phase2Decision !== undefined && phase2Decision !== '') {
                    forceUpdateField('phase2Decision', phase2Decision, 'Phase 2 Decision');
                } else if (!allowOwnedDuplicateUpdate) {
                    compareAndUpdate('phase2Decision', phase2Decision, 'Phase 2 Decision');
                }
                compareAndUpdate('remark', remark, 'Remark');
                compareAndUpdate('customRemark', customRemark, 'Custom Remark');
                if (phase2InterviewerFeedback !== undefined) {
                    compareAndUpdate('phase2InterviewerFeedback', phase2InterviewerFeedback, 'Phase 2 Interviewer Feedback');
                }
                if (normalizedPhase2InterviewStatus !== undefined) {
                    compareAndUpdate('phase2InterviewStatus', normalizedPhase2InterviewStatus, 'Phase 2 Interview Status');
                }
                const isPhase2DecisionActive = Boolean(candidate.phase2Decision && candidate.phase2Decision !== 'None');
                if ((shouldMarkProfileSharedForPhase2 || isPhase2DecisionActive || Boolean(String(phase2InterviewerFeedback || '').trim())) && !candidate.profileShared) {
                    candidate.profileShared = true;
                    updatedFields.push('Profile Shared');
                }

                if (hasRealResume(resumeUrl) && !hasRealResume(candidate.resumeUrl)) {
                    candidate.resumeUrl = resumeUrl;
                    if (resumePublicId) candidate.resumePublicId = resumePublicId;
                    updatedFields.push('Resume');
                }

                if (normalizedMustHaveSkills.length > 0) {
                    candidate.mustHaveSkills = normalizedMustHaveSkills;
                    updatedFields.push('Must-Have Skills');
                }
                if (normalizedNiceToHaveSkills.length > 0) {
                    candidate.niceToHaveSkills = normalizedNiceToHaveSkills;
                    updatedFields.push('Nice-To-Have Skills');
                }
            } else if (isInterviewerForCandidate) {
                if (phase2InterviewerFeedback !== undefined) {
                    candidate.phase2InterviewerFeedback = phase2InterviewerFeedback;
                }
                if (normalizedPhase2InterviewStatus !== undefined) {
                    candidate.phase2InterviewStatus = normalizedPhase2InterviewStatus;
                }
            }

            let shortlistResult = null;
            if (['Shortlisted', 'Rejected', 'Did Not Turn Up'].includes(candidate.decision)) {
                shortlistResult = await handleCandidateShortlist(candidate, req);
            }

            await candidate.save();

            if (shortlistResult && shortlistResult.hasNewRounds) {
                await sendAutoScheduleNotifications(candidate, shortlistResult.roundsToAdd, req);
            }

            const updatedCandidate = await Candidate.findOne({ _id: candidate._id, companyId: targetCompanyId })
                .populate('uploadedBy', 'firstName lastName email')
                .populate('hiringRequestId', 'requestId roleDetails')
                .populate('interviewRounds.assignedTo', 'firstName lastName email')
                .populate('interviewRounds.evaluatedBy', 'firstName lastName');

            return res.status(200).json({
                message: 'Candidate updated successfully',
                candidate: updatedCandidate,
                isUpdate: true,
                updatedFields
            });
        }

        // New candidate creation mode
        const legacySafeStatus = isDynamicRequest
            ? ''
            : toLegacySafeStatus(hasMeaningfulStatus(status) ? status : DEFAULT_LEGACY_CANDIDATE_STATUS);

        candidate = new Candidate({
            companyId: targetCompanyId,
            submittedByCompanyId: req.companyId,
            hiringRequestId,
            uploadedBy: req.user._id,
            resumeUrl,
            resumePublicId,
            candidateName,
            email,
            mobile,
            source: normalizedSource,
            referralName: normalizedReferralName,
            profilePulledBy,
            calledBy,
            rate,
            currentCTC,
            expectedCTC,
            profileShared: (shouldMarkProfileSharedForPhase2 || Boolean(phase2Decision && phase2Decision !== 'None')) ? true : Boolean(profileShared),
            phase2Decision,
            phase2InterviewerFeedback,
            phase2InterviewStatus: normalizedPhase2InterviewStatus,
            inHandOffer: normalizedInHandOffer,
            offerCompany,
            offerCTC,
            offerJoiningDate,
            preference,
            totalExperience,
            relevantExperience: relevantExperience !== undefined && relevantExperience !== null ? Number(relevantExperience) : 0,
            qualification,
            currentCompany,
            pastExperience,
            currentLocation,
            preferredLocation,
            tatToJoin,
            noticePeriod,
            lastWorkingDay,
            decision: req.body.decision || 'None',
            status: legacySafeStatus,
            remark,
            customRemark,
            mustHaveSkills: normalizedMustHaveSkills,
            niceToHaveSkills: normalizedNiceToHaveSkills,
            interviewRounds: interviewRounds || [],
            statusHistory: legacySafeStatus ? [{
                status: legacySafeStatus,
                changedBy: req.user._id,
                changedAt: new Date(),
                remark
            }] : []
        });

        if (isDynamicRequest) {
            const dynamicStatusApplied = applyDynamicImportedStatus(candidate, hiringRequest, status);
            if (hasMeaningfulStatus(status) && !dynamicStatusApplied) {
                return res.status(400).json({
                    message: `Status "${status}" is not valid for the current dynamic phase`
                });
            }
        }

        let shortlistResult = null;
        if (['Shortlisted', 'Rejected', 'Did Not Turn Up'].includes(candidate.decision)) {
            shortlistResult = await handleCandidateShortlist(candidate, req);
        }

        await candidate.save();

        if (shortlistResult && shortlistResult.hasNewRounds) {
            await sendAutoScheduleNotifications(candidate, shortlistResult.roundsToAdd, req);
        }

        const populatedCandidate = await Candidate.findOne({ _id: candidate._id, companyId: targetCompanyId })
            .populate('uploadedBy', 'firstName lastName email')
            .populate('hiringRequestId', 'requestId roleDetails')
            .populate('interviewRounds.assignedTo', 'firstName lastName email')
            .populate('interviewRounds.evaluatedBy', 'firstName lastName');

        if (!req.body.suppressNotification && hiringRequest.resumeNotificationSettings?.enabled) {
            await sendRequisitionResumeAddedEmail({
                companyId: targetCompanyId,
                requisitionTitle: hiringRequest.roleDetails?.title || 'Hiring Request',
                requisitionCode: hiringRequest.requestId || '',
                notificationSettings: hiringRequest.resumeNotificationSettings,
                count: 1,
                uploadedByName: getUserDisplayName(req.user) || 'Recruiter',
                link: `/ta/view/${hiringRequest._id}`
            });
        }

        res.status(201).json({
            message: 'Candidate created successfully',
            candidate: populatedCandidate,
            isUpdate: false
        });

    } catch (error) {
        console.error('Error creating candidate:', error);
        if (error.code === 11000) {
            return res.status(409).json({ message: DUPLICATE_CANDIDATE_MESSAGE });
        }
        res.status(500).json({ message: 'Server error', error: error.message });
    }
};

// Get all candidates for a hiring request
const getCandidatesByHiringRequest = async (req, res) => {
    try {
        const { hiringRequestId } = req.params;
        const {
            dateField,
            startDate,
            endDate,
            dateFrom,
            dateTo,
            paginate,
            page = 1,
            limit = 15
        } = req.query;

        if (!mongoose.Types.ObjectId.isValid(hiringRequestId)) {
            return res.status(400).json({ message: 'Invalid Hiring Request ID format' });
        }

        const hiringRequest = await HiringRequest.findOne({
            _id: hiringRequestId,
            $or: [
                { companyId: req.companyId },
                { 'sharedTenants.companyId': req.companyId }
            ]
        }).lean();
        if (!hiringRequest) {
            return res.status(404).json({ message: 'Hiring request not found' });
        }

        const hasHiringRequestAccess = await canAccessHiringRequest(hiringRequest, req.companyId, req.user, { action: 'view' });

        if (!hasHiringRequestAccess) {
            return res.status(403).json({ message: 'Forbidden: You do not have permission to view this request' });
        }

        const isOwner = String(hiringRequest.companyId) === String(req.companyId);
        let shareType = 'all';
        if (!isOwner) {
            const shareItem = (hiringRequest.sharedTenants || []).find(
                st => String(st.companyId) === String(req.companyId)
            );
            shareType = shareItem?.shareType || 'all';
        }

        let candidateQuery;
        if (!isOwner) {
            const segregationFilter = buildTenantSegregationFilter(hiringRequest, req.companyId);
            candidateQuery = {
                hiringRequestId,
                companyId: hiringRequest.companyId,
                isDeleted: { $ne: true },
                ...(segregationFilter || {})
            };
        } else {
            candidateQuery = await buildAccessibleCandidateQuery(
                req.companyId,
                req.user,
                { hiringRequestId },
                { capability: TA_CAPABILITIES.VIEW }
            );
        }

        const effectiveStartDate = startDate || dateFrom;
        const effectiveEndDate = endDate || dateTo;
        applyDateRangeFilterToCandidateQuery(candidateQuery, dateField, effectiveStartDate, effectiveEndDate);

        const candidates = await Candidate.find(candidateQuery)
            .populate('uploadedBy', 'firstName lastName email')
            .populate('submittedByCompanyId', 'name subdomain')
            .populate('hiringRequestId', 'requestId roleDetails')
            .populate('applicantId', APPLICANT_REVIEW_SELECT)
            .populate('interviewRounds.assignedTo', 'firstName lastName email')
            .populate('interviewRounds.evaluatedBy', 'firstName lastName')
            .sort({ uploadedAt: -1 })
            .lean();

        let ownerCompanyDoc = null;
        if (isOwner) {
            ownerCompanyDoc = (req.company && String(req.company._id) === String(hiringRequest.companyId))
                ? req.company
                : await Company.findById(hiringRequest.companyId).select('name subdomain').lean();
        }
        const duplicateAnalysis = isOwner ? buildRequisitionDuplicateAnalysis(candidates) : null;

        const candidateIds = candidates.map((c) => c._id).filter(Boolean);
        const [enrichedCandidates, atsLinks] = await Promise.all([
            enrichCandidatesWithPublicProfiles(candidates, req.companyId),
            candidateIds.length > 0
                ? AtsCandidate.find({
                    companyId: hiringRequest.companyId,
                    sourceTaCandidateId: { $in: candidateIds },
                    isDeleted: { $ne: true }
                }).select('sourceTaCandidateId reviewDecision atsStatus reviewComments statusHistory').lean()
                : Promise.resolve([])
        ]);
        let serializedCandidates = enrichedCandidates.map((candidate) => {
            const serialized = serializeCandidateForViewer({
                candidate,
                user: req.user,
                hiringRequest
            });

            if (isOwner) {
                const submitterId = getCandidateSubmitterCompanyId(candidate, hiringRequest.companyId);
                const isOwnSubmission = submitterId === String(hiringRequest.companyId);
                const sharedTenantMatch = (hiringRequest.sharedTenants || []).find(
                    (st) => String(st.companyId?._id || st.companyId) === submitterId
                );
                const submitterName = candidate?.submittedByCompanyId?.name
                    || (isOwnSubmission ? (ownerCompanyDoc?.name || 'Owner Workspace') : (sharedTenantMatch?.tenantName || sharedTenantMatch?.tenantSubdomain || 'Partner Workspace'));
                const submitterSubdomain = candidate?.submittedByCompanyId?.subdomain
                    || (isOwnSubmission ? (ownerCompanyDoc?.subdomain || '') : (sharedTenantMatch?.tenantSubdomain || ''));
                const dupMeta = duplicateAnalysis?.duplicateMetaById?.get(String(candidate._id));

                serialized.submittedByCompanyId = submitterId;
                serialized.submittedByTenant = {
                    companyId: submitterId,
                    name: submitterName,
                    subdomain: submitterSubdomain,
                    isOwner: isOwnSubmission
                };
                serialized.isDuplicateEntry = Boolean(dupMeta?.isDuplicateEntry);
                serialized.duplicateGroupKey = dupMeta?.duplicateGroupKey || null;
                serialized.duplicateGroupSize = dupMeta?.duplicateGroupSize || 1;
            }

            return serialized;
        });

        let tenantSummary = [];
        if (isOwner) {
            const tenantCounts = new Map();
            const ownerIdStr = String(hiringRequest.companyId);
            tenantCounts.set(ownerIdStr, {
                companyId: ownerIdStr,
                name: ownerCompanyDoc?.name || 'Owner Workspace',
                subdomain: ownerCompanyDoc?.subdomain || '',
                isOwner: true,
                totalCandidates: 0
            });

            (hiringRequest.sharedTenants || []).forEach((st) => {
                const stId = String(st.companyId?._id || st.companyId || '');
                if (!stId) return;
                if (!tenantCounts.has(stId)) {
                    tenantCounts.set(stId, {
                        companyId: stId,
                        name: st.tenantName || st.tenantSubdomain || 'Partner Workspace',
                        subdomain: st.tenantSubdomain || '',
                        isOwner: false,
                        status: st.status || 'Pending',
                        totalCandidates: 0
                    });
                }
            });

            serializedCandidates.forEach((cand) => {
                const sId = cand.submittedByCompanyId || ownerIdStr;
                if (!tenantCounts.has(sId)) {
                    tenantCounts.set(sId, {
                        companyId: sId,
                        name: cand.submittedByTenant?.name || 'Partner Workspace',
                        subdomain: cand.submittedByTenant?.subdomain || '',
                        isOwner: sId === ownerIdStr,
                        totalCandidates: 0
                    });
                }
                tenantCounts.get(sId).totalCandidates += 1;
            });

            tenantSummary = Array.from(tenantCounts.values());
        }

        const targetPhase = Number(req.query.activePhase) || 1;

        // Apply cross-tenant data scope restrictions if shared
        if (!isOwner) {
            if (shareType === 'phase1') {
                if (targetPhase !== 1) {
                    serializedCandidates = [];
                } else {
                    serializedCandidates = serializedCandidates.filter(c => !isProfileSharedCandidate(c));
                }
            } else if (shareType === 'phase2') {
                if (targetPhase !== 2) {
                    serializedCandidates = [];
                } else {
                    serializedCandidates = serializedCandidates.filter(isProfileSharedCandidate);
                }
            } else if (shareType === 'public_applications') {
                serializedCandidates = serializedCandidates.filter(c => Boolean(c.publicApplicationId || c.isPublicApplication || c.source === 'Public Application'));
            } else {
                // shareType === 'all'
                if (targetPhase === 2) {
                    serializedCandidates = serializedCandidates.filter(isProfileSharedCandidate);
                } else if (targetPhase === 3) {
                    serializedCandidates = serializedCandidates.filter(c => c.phase2Decision === 'Selected');
                }
            }
        } else {
            if (targetPhase === 2) {
                serializedCandidates = serializedCandidates.filter(isProfileSharedCandidate);
            } else if (targetPhase === 3) {
                serializedCandidates = serializedCandidates.filter(c => c.phase2Decision === 'Selected');
            }
        }

        const filterStatus = String(req.query.filterStatus || 'All').trim();
        if (filterStatus !== 'All') {
            const mainStatuses = ['Interested', 'Not Interested', 'Not Relevant', 'Not Picking', 'High expectation', 'Long Notice period', 'Location Not suitable'];
            if (['Other', 'None', 'OTH'].includes(filterStatus)) {
                serializedCandidates = serializedCandidates.filter(c => !mainStatuses.includes(c.status));
            } else {
                serializedCandidates = serializedCandidates.filter(c => c.status === filterStatus);
            }
        }

        const filterDecision = String(req.query.filterDecision || 'All').trim();
        if (filterDecision !== 'All') {
            if (targetPhase === 2) {
                if (filterDecision === 'Shortlisted_Selected' || filterDecision === 'Shortlisted') {
                    serializedCandidates = serializedCandidates.filter(c => c.phase2Decision === 'Shortlisted' || c.phase2Decision === 'Selected');
                } else {
                    serializedCandidates = serializedCandidates.filter(c => (c.phase2Decision || 'None') === filterDecision);
                }
            } else if (targetPhase === 3) {
                if (filterDecision === 'No Show_Offer Declined') {
                    serializedCandidates = serializedCandidates.filter(c => c.phase3Decision === 'No Show' || c.phase3Decision === 'Offer Declined');
                } else if (filterDecision === 'Offer Sent') {
                    serializedCandidates = serializedCandidates.filter(c => ['Offer Sent', 'Offer Accepted', 'Joined'].includes(c.phase3Decision));
                } else if (filterDecision === 'Offer Accepted') {
                    serializedCandidates = serializedCandidates.filter(c => ['Offer Accepted', 'Joined'].includes(c.phase3Decision));
                } else {
                    serializedCandidates = serializedCandidates.filter(c => (c.phase3Decision || 'None') === filterDecision);
                }
            } else {
                serializedCandidates = serializedCandidates.filter(c => (c.decision || 'None') === filterDecision);
            }
        }

        const filterInterviewStatus = String(req.query.filterInterviewStatus || 'All').trim();
        if (filterInterviewStatus !== 'All') {
            if (targetPhase === 2) {
                if (filterInterviewStatus === 'Scheduled') {
                    serializedCandidates = serializedCandidates.filter(c =>
                        (c.phase2InterviewStatus && c.phase2InterviewStatus !== 'None') ||
                        (Array.isArray(c.interviewRounds) && c.interviewRounds.some(r => Number(r.phase || 1) === 2))
                    );
                } else {
                    serializedCandidates = serializedCandidates.filter(c => (c.phase2InterviewStatus || 'None') === filterInterviewStatus);
                }
            } else {
                if (filterInterviewStatus === 'Scheduled') {
                    serializedCandidates = serializedCandidates.filter(c => Array.isArray(c.interviewRounds) && c.interviewRounds.length > 0);
                }
            }
        }

        const filterInterviewRound = String(req.query.filterInterviewRound || req.query.interviewRound || '').trim();
        const filterDynamicStage = String(req.query.filterDynamicStage || '').trim();
        const isNotScheduledFilter = filterDynamicStage && filterDynamicStage.startsWith('NotScheduled_');

        if (filterInterviewRound && !isNotScheduledFilter) {
            const targetRound = filterInterviewRound.toLowerCase();
            serializedCandidates = serializedCandidates.filter(c => {
                const rounds = Array.isArray(c.interviewRounds)
                    ? c.interviewRounds.filter(r => Number(r.phase || 1) === targetPhase)
                    : [];
                return rounds.some(r => String(r.levelName || '').trim().toLowerCase() === targetRound);
            });
        }

        if (filterDynamicStage && filterDynamicStage !== 'All') {
            const parts = filterDynamicStage.split('_');
            const statusType = parts[0];
            const targetRoundName = parts.slice(1).join('_').trim().toLowerCase();
            serializedCandidates = serializedCandidates.filter(c => {
                const rounds = Array.isArray(c.interviewRounds)
                    ? c.interviewRounds.filter(r => Number(r.phase || 1) === targetPhase)
                    : [];

                if (statusType === 'NotScheduled' || statusType === 'Unscheduled') {
                    const hasTargetRound = rounds.some(r => String(r.levelName || '').trim().toLowerCase() === targetRoundName);
                    return !hasTargetRound;
                }
                const targetRoundObj = rounds.find(r => String(r.levelName || '').trim().toLowerCase() === targetRoundName);
                if (!targetRoundObj) return false;
                const s = String(targetRoundObj.status || 'Pending').trim();
                if (statusType === 'Cleared') return s === 'Passed' || s === 'Pass' || s === 'Shortlisted';
                if (statusType === 'Failed') return s === 'Failed' || s === 'Fail' || s === 'Rejected';
                if (statusType === 'DNTU') return s === 'Did Not Turn Up' || s === 'Did Not Turnup' || s === 'Skipped' || s === 'No Show' || s === 'DNTU';
                if (statusType === 'LIB') return s === 'Left in between' || s === 'Left In Between' || s === 'LIB';
                if (statusType === 'Pending') return s === 'Pending' || s === 'Scheduled';
                return true;
            });
        }

        const filterPreference = String(req.query.filterPreference || 'All').trim();
        if (filterPreference !== 'All') {
            serializedCandidates = serializedCandidates.filter(c => c.preference === filterPreference);
        }

        const filterExperience = String(req.query.filterExperience || '').trim();
        if (filterExperience !== '') {
            const minExp = Number(filterExperience);
            if (!isNaN(minExp)) {
                serializedCandidates = serializedCandidates.filter(c => c.totalExperience !== undefined && c.totalExperience !== null && Number(c.totalExperience) >= minExp);
            }
        }

        const filterAiScore = String(req.query.filterAiScore || 'All').trim();
        if (filterAiScore !== 'All' && filterAiScore !== '') {
            const minAiScore = Number(filterAiScore);
            if (!isNaN(minAiScore)) {
                serializedCandidates = serializedCandidates.filter(c => {
                    const rounds = Array.isArray(c.interviewRounds)
                        ? c.interviewRounds.filter(r => Number(r.phase || 1) === targetPhase)
                        : [];
                    return rounds.some(r =>
                        r?.aiScreeningScore !== undefined && r?.aiScreeningScore !== null && r?.aiScreeningScore !== '' && Number(r.aiScreeningScore) >= minAiScore
                    );
                });
            }
        }

        let filterPulledBy = [];
        try {
            if (req.query.filterPulledBy) {
                filterPulledBy = JSON.parse(req.query.filterPulledBy);
            }
        } catch { }
        if (Array.isArray(filterPulledBy) && filterPulledBy.length > 0) {
            serializedCandidates = serializedCandidates.filter(c => filterPulledBy.includes(String(c.profilePulledBy || '').trim()));
        }

        let filterUploadedBy = [];
        try {
            if (req.query.filterUploadedBy) {
                filterUploadedBy = JSON.parse(req.query.filterUploadedBy);
            }
        } catch { }
        if (Array.isArray(filterUploadedBy) && filterUploadedBy.length > 0) {
            const getUploaderName = (c) => `${c.uploadedBy?.firstName || ''} ${c.uploadedBy?.lastName || ''}`.trim();
            serializedCandidates = serializedCandidates.filter(c => filterUploadedBy.includes(getUploaderName(c)));
        }

        const filterUploadType = String(req.query.filterUploadType || 'All').trim();
        if (filterUploadType !== 'All') {
            serializedCandidates = serializedCandidates.filter(c => {
                const type = (typeof c.resumeUrl === 'string' && /^https?:\/\//i.test(c.resumeUrl.trim())) ? 'CV' : 'Excel';
                return type === filterUploadType;
            });
        }

        const filterTransferred = String(req.query.filterTransferred || 'All').trim();
        if (filterTransferred !== 'All') {
            if (filterTransferred === 'Transferred') {
                serializedCandidates = serializedCandidates.filter(c => c.isTransferred === true);
            } else {
                serializedCandidates = serializedCandidates.filter(c => c.isTransferred !== true);
            }
        }

        const search = String(req.query.search || '').trim().toLowerCase();
        if (search) {
            serializedCandidates = serializedCandidates.filter(c => String(c.candidateName || '').toLowerCase().includes(search));
        }

        const filterSubmittedByTenant = String(req.query.filterSubmittedByTenant || 'All').trim();
        if (isOwner && filterSubmittedByTenant && filterSubmittedByTenant !== 'All') {
            serializedCandidates = serializedCandidates.filter(
                (c) => String(c.submittedByCompanyId || hiringRequest.companyId) === filterSubmittedByTenant
            );
        }

        if (atsLinks.length > 0) {
            const atsMap = new Map(atsLinks.map((a) => [String(a.sourceTaCandidateId), a]));
            serializedCandidates = serializedCandidates.map((c) => {
                const linked = atsMap.get(String(c._id));
                return linked
                    ? {
                        ...c,
                        atsReviewDecision: linked.reviewDecision,
                        atsStatus: linked.atsStatus,
                        atsRejectionReason: extractAtsRejectionReason(linked)
                    }
                    : c;
            });
        }

        const filterDuplicatesOnly = parseBooleanQueryValue(req.query.filterDuplicatesOnly);
        if (isOwner && filterDuplicatesOnly) {
            serializedCandidates = serializedCandidates
                .filter((c) => Boolean(c.isDuplicateEntry))
                .sort((a, b) => {
                    const groupCmp = String(a.duplicateGroupKey || '').localeCompare(String(b.duplicateGroupKey || ''));
                    if (groupCmp !== 0) return groupCmp;
                    return new Date(a.uploadedAt || 0).getTime() - new Date(b.uploadedAt || 0).getTime();
                });
        }

        const duplicateSummary = isOwner ? {
            duplicateCandidateCount: duplicateAnalysis?.duplicateCandidateCount || 0,
            duplicateGroupCount: duplicateAnalysis?.duplicateGroupCount || 0,
            allowDuplicateCandidates: Boolean(hiringRequest?.sharingSettings?.allowDuplicateCandidates),
            segregateTenantData: Boolean(hiringRequest?.sharingSettings?.segregateTenantData)
        } : null;

        if (parseBooleanQueryValue(paginate)) {
            const paginatedResponse = buildLegacyCandidateListResponse({
                candidates: serializedCandidates,
                filters: {
                    activePhase: req.query.activePhase,
                    search: req.query.search,
                    filterPreference: req.query.filterPreference,
                    filterStatus: req.query.filterStatus,
                    filterDecision: req.query.filterDecision,
                    filterExperience: req.query.filterExperience,
                    filterInterviewStatus: req.query.filterInterviewStatus,
                    filterAiScore: req.query.filterAiScore,
                    filterRating: req.query.filterRating,
                    filterPulledBy: req.query.filterPulledBy,
                    filterUploadedBy: req.query.filterUploadedBy,
                    filterUploadType: req.query.filterUploadType,
                    filterTransferred: req.query.filterTransferred,
                    filterProfileShared: parseBooleanQueryValue(req.query.filterProfileShared),
                    filterInterviewRound: req.query.filterInterviewRound || req.query.interviewRound,
                    filterDynamicStage: req.query.filterDynamicStage,
                    filterSubmittedByTenant: req.query.filterSubmittedByTenant,
                    filterDuplicatesOnly
                },
                page,
                limit
            });

            if (isOwner) {
                paginatedResponse.tenantSummary = tenantSummary;
                paginatedResponse.duplicateSummary = duplicateSummary;
            }

            return res.status(200).json(paginatedResponse);
        }

        res.status(200).json({
            count: serializedCandidates.length,
            candidates: serializedCandidates,
            ...(isOwner ? { tenantSummary, duplicateSummary } : {})
        });

    } catch (error) {
        console.error('Error fetching candidates:', error);
        res.status(500).json({ message: 'Server error', error: error.message });
    }
};

// Get shortlisted candidates for a hiring request with pagination
const getShortlistedCandidates = async (req, res) => {
    try {
        const { hiringRequestId } = req.params;

        if (!mongoose.Types.ObjectId.isValid(hiringRequestId)) {
            return res.status(400).json({ message: 'Invalid Hiring Request ID format' });
        }

        const page = parseInt(req.query.page, 10) || 1;
        const limit = parseInt(req.query.limit, 10) || 10;
        const skip = (page - 1) * limit;

        const hiringRequest = await HiringRequest.findOne({
            _id: hiringRequestId,
            $or: [
                { companyId: req.companyId },
                { 'sharedTenants.companyId': req.companyId }
            ]
        }).lean();
        if (!hiringRequest) {
            return res.status(404).json({ message: 'Hiring request not found' });
        }

        const hasHiringRequestAccess = await canAccessHiringRequest(hiringRequest, req.companyId, req.user, { action: 'view' });

        if (!hasHiringRequestAccess) {
            return res.status(403).json({ message: 'Forbidden: You do not have permission to view this request' });
        }

        const isOwner = String(hiringRequest.companyId) === String(req.companyId);
        let query;
        if (!isOwner) {
            const segregationFilter = buildTenantSegregationFilter(hiringRequest, req.companyId);
            const sharedVisibilityOr = [
                { profileShared: true },
                { profileShared: { $exists: false }, decision: 'Shortlisted' }
            ];
            query = segregationFilter
                ? {
                    hiringRequestId,
                    companyId: hiringRequest.companyId,
                    isDeleted: { $ne: true },
                    $and: [{ $or: sharedVisibilityOr }, segregationFilter]
                }
                : {
                    hiringRequestId,
                    companyId: hiringRequest.companyId,
                    isDeleted: { $ne: true },
                    $or: sharedVisibilityOr
                };
        } else {
            query = await buildAccessibleCandidateQuery(req.companyId, req.user, {
                hiringRequestId,
                $or: [
                    { profileShared: true },
                    { profileShared: { $exists: false }, decision: 'Shortlisted' }
                ]
            }, { capability: TA_CAPABILITIES.VIEW });
        }

        const totalOptions = await Candidate.countDocuments(query);
        const candidates = await Candidate.find(query)
            .populate('uploadedBy', 'firstName lastName')
            .populate('hiringRequestId', 'requestId roleDetails')
            .populate('interviewRounds.assignedTo', 'firstName lastName')
            .populate('interviewRounds.evaluatedBy', 'firstName lastName')
            .select('candidateName email mobile status decision profileShared uploadedAt interviewRounds profilePulledBy calledBy rate totalExperience relevantExperience currentCTC expectedCTC pastExperience currentCompany offerCompany offerJoiningDate lastWorkingDay currentLocation preferredLocation noticePeriod tatToJoin qualification remark customRemark mustHaveSkills skillRatings phase2Decision phase2InterviewerFeedback phase2InterviewStatus')
            .sort({ uploadedAt: -1 })
            .skip(skip)
            .limit(limit)
            .lean();

        const serializedCandidates = candidates.map((candidate) => serializeCandidateForViewer({
            candidate,
            user: req.user,
            hiringRequest
        }));

        res.status(200).json({
            count: totalOptions,
            totalPages: Math.ceil(totalOptions / limit),
            currentPage: page,
            candidates: serializedCandidates
        });

    } catch (error) {
        console.error('Error fetching shortlisted candidates:', error);
        res.status(500).json({ message: 'Server error', error: error.message });
    }
};

const getCandidateByIdPayload = async (req) => {
    const { id } = req.params;

    let candidateData = await Candidate.findOne({ _id: id, companyId: req.companyId })
        .populate('uploadedBy', 'firstName lastName email')
        .populate('hiringRequestId', 'requestId roleDetails requirements client clientConfidential')
        .populate('transferredFrom', 'requestId roleDetails client')
        .populate('applicantId', APPLICANT_REVIEW_SELECT)
        .populate('statusHistory.changedBy', 'firstName lastName')
        .populate('interviewRounds.assignedTo', 'firstName lastName email')
        .populate('interviewRounds.evaluatedBy', 'firstName lastName')
        .lean();

    if (!candidateData) {
        const candidateAny = await Candidate.findOne({ _id: id })
            .populate('uploadedBy', 'firstName lastName email')
            .populate('hiringRequestId', 'requestId roleDetails requirements client clientConfidential sharedTenants companyId')
            .populate('transferredFrom', 'requestId roleDetails client')
            .populate('applicantId', APPLICANT_REVIEW_SELECT)
            .populate('statusHistory.changedBy', 'firstName lastName')
            .populate('interviewRounds.assignedTo', 'firstName lastName email')
            .populate('interviewRounds.evaluatedBy', 'firstName lastName')
            .lean();

        if (candidateAny && candidateAny.hiringRequestId) {
            const hr = candidateAny.hiringRequestId;
            const isShared = Array.isArray(hr.sharedTenants) && hr.sharedTenants.some(
                st => String(st.companyId?._id || st.companyId) === String(req.companyId)
            );
            if (isShared) {
                candidateData = candidateAny;
            }
        }
    }

    if (!candidateData) {
        return { status: 404, body: { message: 'Candidate not found' } };
    }

    const hiringRequest = await getCandidateHiringRequestForAccess(candidateData, req.companyId);
    const { hasAccess } = await ensureCandidateCapability(
        candidateData,
        req.companyId,
        req.user,
        TA_CAPABILITIES.VIEW,
        { hiringRequest }
    );
    if (!hasAccess) {
        return { status: 403, body: { message: 'Forbidden: You do not have permission to view this candidate' } };
    }

    if (candidateData.hiringRequestId?.requirements) {
        const hrr = candidateData.hiringRequestId.requirements;
        const currentRatings = candidateData.skillRatings || [];
        let hasChanges = false;

        const syncSkills = (skills, category) => {
            if (!skills || !Array.isArray(skills)) return;
            skills.forEach((skill) => {
                const exists = currentRatings.some((rating) => rating.skill.toLowerCase() === skill.toLowerCase());
                if (!exists) {
                    currentRatings.push({ skill, rating: 0, category });
                    hasChanges = true;
                }
            });
        };

        const mustHaveSkillList = Array.isArray(hrr.mustHaveSkills)
            ? hrr.mustHaveSkills
            : [
                ...(Array.isArray(hrr.mustHaveSkills?.technical) ? hrr.mustHaveSkills.technical : []),
                ...(Array.isArray(hrr.mustHaveSkills?.softSkills) ? hrr.mustHaveSkills.softSkills : [])
            ];

        syncSkills(mustHaveSkillList, 'Must-Have');
        syncSkills(hrr.niceToHaveSkills, 'Nice-To-Have');

        if (hasChanges) {
            await Candidate.findOneAndUpdate({ _id: id, companyId: req.companyId }, { $set: { skillRatings: currentRatings } });
            candidateData.skillRatings = currentRatings;
        }
    }

    let candidate = await enrichCandidatesWithPublicProfiles(candidateData, req.companyId);

    if (candidate && candidate.remark) {
        if (candidate.transferredFrom && typeof candidate.transferredFrom === 'object') {
            const originIdStr = String(candidate.transferredFrom._id);
            const originName = candidate.transferredFrom.roleDetails?.title || candidate.transferredFrom.roleDetails?.jobTitle || candidate.transferredFrom.requestId || 'previous requisition';

            if (candidate.remark.includes(originIdStr)) {
                candidate.remark = candidate.remark.split(originIdStr).join(originName);
            }
        }
        candidate.remark = candidate.remark.replace(/REQ-[A-Za-z0-9_-]+\s*\(([^)]+)\)/g, '$1');
        const hasDatePattern = /on \d{2} [A-Za-z]{3} \d{4}/.test(candidate.remark);
        if (!hasDatePattern && (candidate.remark.startsWith('Transferred from') || candidate.remark.startsWith('Transferred and updated from'))) {
            const transferDate = candidate.updatedAt || candidate.createdAt || new Date();
            const d = new Date(transferDate);
            const day = String(d.getDate()).padStart(2, '0');
            const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
            const month = months[d.getMonth()];
            const year = d.getFullYear();
            let hours = d.getHours();
            const minutes = String(d.getMinutes()).padStart(2, '0');
            const ampm = hours >= 12 ? 'PM' : 'AM';
            hours = hours % 12;
            hours = hours ? hours : 12;
            const strHours = String(hours).padStart(2, '0');
            const formattedDate = `${day} ${month} ${year} at ${strHours}:${minutes} ${ampm}`;

            candidate.remark = candidate.remark.replace(
                /^(Transferred(?: and updated)? from [^.\n]+)/,
                `$1 on ${formattedDate}`
            );
        }
        candidate.remark = candidate.remark
            .replace(/\.?\s*(?:Original|Latest)\s+remark:\s*(?:None|undefined|null)\s*$/i, '.')
            .trim();
    }

    const hasHiringRequestAccess = await canAccessHiringRequest(hiringRequest, req.companyId, req.user, { action: 'view' });

    if (!hasHiringRequestAccess) {
        const interviewerOnly = await isInterviewerOnlyView({
            candidate,
            hiringRequest,
            companyId: req.companyId,
            user: req.user
        });

        if (!interviewerOnly) {
            return { status: 403, body: { message: 'Forbidden: You do not have permission to view this candidate' } };
        }

        candidate = sanitizeCandidateForInterviewer(candidate);
    }

    const serialized = serializeCandidateForViewer({
        candidate,
        user: req.user,
        hiringRequest,
        interviewerOnly: !hasHiringRequestAccess
    });
    const atsLinked = await AtsCandidate.findOne({
        companyId: hiringRequest.companyId,
        sourceTaCandidateId: candidate._id,
        isDeleted: { $ne: true }
    }).select('reviewDecision atsStatus reviewComments statusHistory').lean();

    return {
        status: 200,
        body: atsLinked
            ? {
                ...serialized,
                atsReviewDecision: atsLinked.reviewDecision,
                atsStatus: atsLinked.atsStatus,
                atsRejectionReason: extractAtsRejectionReason(atsLinked)
            }
            : serialized
    };
};

// Get single candidate by ID
const getCandidateById = async (req, res) => {
    try {
        const response = await getCandidateByIdPayload(req);
        res.status(response.status).json(response.body);
    } catch (error) {
        console.error('Error fetching candidate:', error);
        res.status(500).json({ message: 'Server error', error: error.message });
    }
};

const getCandidateDetailsById = async (req, res) => {
    try {
        const response = await getCandidateByIdPayload(req);
        if (response.status !== 200) {
            return res.status(response.status).json(response.body);
        }
        res.status(200).json(response.body);
    } catch (error) {
        console.error('Error fetching candidate details:', error);
        res.status(500).json({ message: 'Server error', error: error.message });
    }
};

// Update candidate
const updateCandidate = async (req, res) => {
    try {
        const { id } = req.params;

        let candidate = await Candidate.findOne({ _id: id, companyId: req.companyId });
        if (!candidate) {
            const candidateAny = await Candidate.findOne({ _id: id }).populate('hiringRequestId');
            if (candidateAny && candidateAny.hiringRequestId) {
                const hr = candidateAny.hiringRequestId;
                const shareEntry = Array.isArray(hr.sharedTenants) && hr.sharedTenants.find(
                    st => String(st.companyId) === String(req.companyId)
                );
                if (shareEntry && !['Pending', 'Rejected'].includes(shareEntry.status)) {
                    if (shareEntry.accessLevel === 'view_only') {
                        return res.status(403).json({
                            message: 'This shared requisition is configured as View Only. Editing candidates is disabled.'
                        });
                    }
                    candidate = candidateAny;
                }
            }
        }
        if (!candidate) {
            return res.status(404).json({ message: 'Candidate not found' });
        }

        const { hasAccess } = await ensureCandidateCapability(candidate, req.companyId, req.user, TA_CAPABILITIES.EDIT);
        if (!hasAccess) {
            return res.status(403).json({ message: 'Forbidden: You do not have permission to update this candidate' });
        }

        const {
            candidateName,
            name,
            email,
            mobile,
            source,
            referralName,
            profilePulledBy,
            calledBy,
            rate,
            currentCTC,
            expectedCTC,
            inHandOffer,
            offerCompany,
            offerCTC,
            offerJoiningDate,
            preference,
            totalExperience,
            relevantExperience,
            qualification,
            currentCompany,
            pastExperience,
            currentLocation,
            preferredLocation,
            tatToJoin,
            noticePeriod,
            lastWorkingDay,
            status,
            decision,
            profileShared,
            hiddenFromClient,
            phase2Decision,
            remark,
            phase2InterviewerFeedback,
            phase2InterviewStatus,
            mustHaveSkills,
            niceToHaveSkills,
            resumeUrl,
            resumePublicId
        } = req.body || {};

        // Handle status updates for dynamic vs legacy hiring requests
        if (hasMeaningfulStatus(status)) {
            const hiringRequest = await HiringRequest.findOne({
                _id: candidate.hiringRequestId,
                $or: [
                    { companyId: req.companyId },
                    { 'sharedTenants.companyId': req.companyId }
                ]
            });
            if (isDynamicHiringRequest(hiringRequest)) {
                const dynamicStatusApplied = applyDynamicImportedStatus(candidate, hiringRequest, status);
                if (!dynamicStatusApplied) {
                    return res.status(400).json({
                        message: `Status "${status}" is not valid for the current dynamic phase`
                    });
                }
            } else if (status !== candidate.status) {
                candidate.statusHistory.push({
                    status,
                    changedBy: req.user._id,
                    changedAt: new Date(),
                    remark: remark || ''
                });
                candidate.status = status;
            }
        }

        const nameToSet = candidateName !== undefined ? candidateName : name;
        if (nameToSet !== undefined) candidate.candidateName = nameToSet;
        if (email !== undefined) candidate.email = email;
        if (mobile !== undefined) candidate.mobile = mobile;

        if (source !== undefined) {
            candidate.source = String(source || '').trim();
            if (candidate.source === 'Referral' && referralName !== undefined) {
                candidate.referralName = String(referralName || '').trim();
            } else if (candidate.source !== 'Referral') {
                candidate.referralName = '';
            }
        } else if (referralName !== undefined) {
            candidate.referralName = String(referralName || '').trim();
        }

        if (profilePulledBy !== undefined) candidate.profilePulledBy = profilePulledBy;
        if (calledBy !== undefined) candidate.calledBy = calledBy;
        if (rate !== undefined) candidate.rate = rate;
        if (currentCTC !== undefined) candidate.currentCTC = currentCTC;
        if (expectedCTC !== undefined) candidate.expectedCTC = expectedCTC;
        if (inHandOffer !== undefined) candidate.inHandOffer = inHandOffer;
        if (offerCompany !== undefined) candidate.offerCompany = offerCompany;
        if (offerCTC !== undefined) candidate.offerCTC = offerCTC;
        if (offerJoiningDate !== undefined) candidate.offerJoiningDate = offerJoiningDate;
        if (preference !== undefined) candidate.preference = preference;
        if (totalExperience !== undefined) candidate.totalExperience = totalExperience;
        if (relevantExperience !== undefined) candidate.relevantExperience = relevantExperience;
        if (qualification !== undefined) candidate.qualification = qualification;
        if (currentCompany !== undefined) candidate.currentCompany = currentCompany;
        if (pastExperience !== undefined) candidate.pastExperience = pastExperience;
        if (currentLocation !== undefined) candidate.currentLocation = currentLocation;
        if (preferredLocation !== undefined) candidate.preferredLocation = preferredLocation;
        if (tatToJoin !== undefined) candidate.tatToJoin = tatToJoin;
        if (noticePeriod !== undefined) candidate.noticePeriod = noticePeriod;
        if (lastWorkingDay !== undefined) candidate.lastWorkingDay = lastWorkingDay;
        if (decision !== undefined) candidate.decision = decision;
        if (profileShared !== undefined) candidate.profileShared = profileShared;
        if (hiddenFromClient !== undefined) candidate.hiddenFromClient = Boolean(hiddenFromClient);
        if (phase2Decision !== undefined) candidate.phase2Decision = phase2Decision;
        if (remark !== undefined) candidate.remark = remark;
        if (phase2InterviewerFeedback !== undefined) candidate.phase2InterviewerFeedback = phase2InterviewerFeedback;
        if (phase2InterviewStatus !== undefined) {
            candidate.phase2InterviewStatus = normalizePhase2InterviewStatus(phase2InterviewStatus);
        }
        if (mustHaveSkills !== undefined) candidate.mustHaveSkills = normalizeSkillList(mustHaveSkills);
        if (niceToHaveSkills !== undefined) candidate.niceToHaveSkills = normalizeSkillList(niceToHaveSkills);
        if (resumeUrl !== undefined) candidate.resumeUrl = resumeUrl;
        if (resumePublicId !== undefined) candidate.resumePublicId = resumePublicId;

        await candidate.save();

        const updatedCandidate = await Candidate.findOne({ _id: id })
            .populate('uploadedBy', 'firstName lastName email')
            .populate('hiringRequestId', 'requestId roleDetails')
            .populate('statusHistory.changedBy', 'firstName lastName');

        res.status(200).json({
            message: 'Candidate updated successfully',
            candidate: updatedCandidate
        });

    } catch (error) {
        console.error('Error updating candidate:', error);
        res.status(500).json({ message: 'Server error', error: error.message });
    }
};

// Delete candidate
const deleteCandidate = async (req, res) => {
    try {
        const { id } = req.params;

        let candidate = await Candidate.findOne({ _id: id, companyId: req.companyId });
        if (!candidate) {
            const candidateAny = await Candidate.findOne({ _id: id }).populate('hiringRequestId');
            if (candidateAny && candidateAny.hiringRequestId) {
                const hr = candidateAny.hiringRequestId;
                const shareEntry = Array.isArray(hr.sharedTenants) && hr.sharedTenants.find(
                    st => String(st.companyId) === String(req.companyId)
                );
                if (shareEntry && !['Pending', 'Rejected'].includes(shareEntry.status)) {
                    if (shareEntry.accessLevel === 'view_only') {
                        return res.status(403).json({
                            message: 'This shared requisition is configured as View Only. Deleting candidates is disabled.'
                        });
                    }
                    candidate = candidateAny;
                }
            }
        }
        if (!candidate) {
            return res.status(404).json({ message: 'Candidate not found' });
        }

        const { hasAccess } = await ensureCandidateCapability(candidate, req.companyId, req.user, TA_CAPABILITIES.EDIT);
        if (!hasAccess) {
            return res.status(403).json({ message: 'Forbidden: You do not have permission to delete this candidate' });
        }

        if (candidate.isTransferredToOnboarding) {
            candidate.isTransferredToOnboarding = false;
            await candidate.save();
            await OnboardingEmployee.deleteOne({ candidateId: id, companyId: candidate.companyId || req.companyId });
        }

        await candidate.softDelete(req.user._id);

        res.status(200).json({ message: 'Candidate moved to bin' });

    } catch (error) {
        console.error('Error deleting candidate:', error);
        res.status(500).json({ message: 'Server error', error: error.message });
    }
};

// Bulk delete candidates (supports duplicate cleanup)
const bulkDeleteCandidates = async (req, res) => {
    try {
        const { candidateIds = [], hiringRequestId } = req.body || {};
        if (!Array.isArray(candidateIds) || candidateIds.length === 0) {
            return res.status(400).json({ message: 'Please select at least one candidate to delete' });
        }

        const validIds = candidateIds.filter((id) => mongoose.Types.ObjectId.isValid(id));
        if (validIds.length === 0) {
            return res.status(400).json({ message: 'No valid candidate IDs provided' });
        }

        const query = {
            _id: { $in: validIds },
            isDeleted: { $ne: true }
        };
        if (hiringRequestId && mongoose.Types.ObjectId.isValid(hiringRequestId)) {
            query.hiringRequestId = hiringRequestId;
        }

        const candidates = await Candidate.find(query).populate('hiringRequestId');
        if (candidates.length === 0) {
            return res.status(404).json({ message: 'No matching candidates found' });
        }

        let deletedCount = 0;
        for (const cand of candidates) {
            const hr = cand.hiringRequestId;
            if (!hr) continue;

            const isCandidateOwner = String(hr.companyId) === String(req.companyId);
            if (!isCandidateOwner) {
                const shareEntry = Array.isArray(hr.sharedTenants) && hr.sharedTenants.find(
                    (st) => String(st.companyId) === String(req.companyId)
                );
                if (!shareEntry || ['Pending', 'Rejected'].includes(shareEntry.status) || shareEntry.accessLevel === 'view_only') {
                    continue;
                }
            }

            const { hasAccess } = await ensureCandidateCapability(cand, req.companyId, req.user, TA_CAPABILITIES.EDIT, { hiringRequest: hr });
            if (!hasAccess) continue;

            if (cand.isTransferredToOnboarding) {
                cand.isTransferredToOnboarding = false;
                await cand.save();
                await OnboardingEmployee.deleteOne({ candidateId: cand._id, companyId: cand.companyId || req.companyId });
            }

            await cand.softDelete(req.user._id);
            deletedCount += 1;
        }

        if (deletedCount === 0) {
            return res.status(403).json({ message: 'Forbidden: You do not have permission to delete the selected candidate(s)' });
        }

        return res.status(200).json({
            message: `${deletedCount} candidate(s) deleted successfully`,
            deletedCount
        });
    } catch (error) {
        console.error('Error bulk deleting candidates:', error);
        return res.status(500).json({ message: 'Server error', error: error.message });
    }
};

const notifyCandidatesAdded = async (req, res) => {
    try {
        const count = Math.max(0, Number(req.body?.count) || 0);
        if (!count) {
            return res.status(200).json({ sent: false });
        }

        const hiringRequest = await HiringRequest.findById(req.params.id)
            .select('companyId requestId roleDetails.title resumeNotificationSettings')
            .lean();
        if (!hiringRequest) {
            return res.status(404).json({ message: 'Hiring request not found' });
        }

        const sent = await sendRequisitionResumeAddedEmail({
            companyId: hiringRequest.companyId,
            requisitionTitle: hiringRequest.roleDetails?.title || 'Hiring Request',
            requisitionCode: hiringRequest.requestId || '',
            notificationSettings: hiringRequest.resumeNotificationSettings,
            count,
            uploadedByName: getUserDisplayName(req.user) || 'Recruiter',
            link: `/ta/view/${hiringRequest._id}`
        });

        return res.status(200).json({ sent });
    } catch (error) {
        console.error('Error sending bulk candidate notification:', error);
        return res.status(500).json({ message: 'Server error', error: error.message });
    }
};

module.exports = {
    createCandidate,
    getCandidatesByHiringRequest,
    getShortlistedCandidates,
    getCandidateByIdPayload,
    getCandidateById,
    getCandidateDetailsById,
    updateCandidate,
    deleteCandidate,
    bulkDeleteCandidates,
    notifyCandidatesAdded
};
