const crypto = require('crypto');
const SequenceCounter = require('../../workflow/sequenceCounter.model');
const Client = require('../../client/client.model');
const Company = require('../../company/company.model');
const { sendEmailForCompany } = require('../../../services/companyEmailService');
const AtsPosition = require('../models/atsPosition.model');
const AtsCandidate = require('../models/atsCandidate.model');
const AtsBucket = require('../models/atsBucket.model');
const AtsClientSubmission = require('../models/atsClientSubmission.model');
const AtsIntegrationConfig = require('../models/atsIntegrationConfig.model');
const { ensurePositionBucket } = require('./review.controller');
const {
    buildBrandedClientEmailHtml,
    generateExcelSummaryBuffer,
    generateZipResumesBuffer,
    generateSimpleSummaryPdfBuffer
} = require('../services/clientBundle.service');
const { notifyUsers } = require('../services/recruitmentNotification.service');
const { recordAtsActivity } = require('../utils/atsAudit');

const prepareClientSubmission = async (req, res) => {
    try {
        const position = req.atsPosition;
        const { candidateIds = [] } = req.body || {};

        const bucket = await ensurePositionBucket(req.companyId, position, req.atsActor.userId);
        const query = {
            companyId: req.companyId,
            positionId: position._id,
            isInApprovedBucket: true
        };
        if (Array.isArray(candidateIds) && candidateIds.length) {
            query._id = { $in: candidateIds };
        }

        const [candidates, clientDoc, integrationCfg] = await Promise.all([
            AtsCandidate.find(query).select('-resumeRawText').sort({ bucketAddedAt: -1 }).lean(),
            position.clientId
                ? Client.findOne({ _id: position.clientId, companyId: req.companyId }).lean()
                : null,
            AtsIntegrationConfig.findOne({ companyId: req.companyId }).select('clientSubmissionTemplates').lean()
        ]);

        const prePopulated = candidates.map((c) => ({
            candidateId: c._id,
            candidateName: c.candidateName,
            email: c.email,
            phone: c.phone,
            totalExperience: c.totalExperience || 0,
            relevantExperience: c.relevantExperience || c.totalExperience || 0,
            currentCompany: c.currentCompany || '',
            currentCTC: c.currentCTC || '',
            expectedCTC: c.expectedCTC || '',
            primarySkills: c.primarySkills || [],
            currentLocation: c.currentLocation || '',
            preferredLocation: c.preferredLocation || c.currentLocation || '',
            noticePeriod: c.noticePeriod || '',
            resumeUrl: c.resumeUrl,
            resumeFileName: c.resumeFileName,
            positionTitle: position.title,
            positionCode: position.positionCode,
            // Client-specific editable fields
            rateCardType: 'Monthly',
            billingRate: '',
            proposedCTC: c.expectedCTC || '',
            noticePeriodConfirmed: c.noticePeriod || '',
            candidateAvailability: c.availabilityLabel || c.noticePeriod || 'Immediate',
            additionalClientInfo: '',
            submissionComment: ''
        }));

        const defaultRecipients = [];
        if (clientDoc?.email) defaultRecipients.push(clientDoc.email);
        (clientDoc?.contactPersons || []).forEach((cp) => {
            if (cp?.email && !defaultRecipients.includes(cp.email)) defaultRecipients.push(cp.email);
        });

        const companyDoc = await Company.findById(req.companyId).select('name settings.email').lean();
        const emailCfg = companyDoc?.settings?.email || {};
        const platformFrom = process.env.EMAIL_FROM || process.env.EMAIL_FROM_ADDRESS || 'no-reply@talentcio.in';
        const platformOpt = {
            _id: 'platform',
            label: `${companyDoc?.name || 'TalentCIO'} Platform – ${platformFrom}`
        };
        const savedAccounts = (emailCfg.accounts || [])
            .filter((a) => String(a.fromAddress || a.email || a.smtp?.user || '').includes('@'))
            .map((a) => {
                const addr = a.fromAddress || a.email || a.smtp?.user || '';
                const displayName = a.fromName || a.name || companyDoc?.name || 'Sender Account';
                return {
                    _id: String(a._id),
                    label: `${displayName} – ${addr}`
                };
            });
        const senderOptions = savedAccounts.length > 0 ? savedAccounts : [platformOpt];
        const defaultEmailAccountId = senderOptions.some((o) => o._id === String(emailCfg.defaultAccountId || ''))
            ? String(emailCfg.defaultAccountId)
            : (senderOptions[0]?._id || 'platform');

        return res.json({
            position,
            bucketCode: bucket.bucketCode,
            client: clientDoc,
            defaultRecipients,
            senderOptions,
            defaultEmailAccountId,
            templates: integrationCfg?.clientSubmissionTemplates || [],
            candidates: prePopulated
        });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to prepare client submission' });
    }
};

const sendToClient = async (req, res) => {
    try {
        const position = req.atsPosition;
        const {
            clientId = position.clientId || null,
            clientName = position.clientName || 'Client',
            channel = 'both',
            templateKey = 'talentcio_standard',
            toEmails = [],
            ccEmails = [],
            bccEmails = [],
            emailSubject = '',
            emailMessage = '',
            submissionComments = '',
            includeZipBundle = true,
            includeExcelSummary = true,
            includePdfSummary = true,
            emailAccountId = null,
            selectedColumns = [],
            customAttachments = [],
            candidates = []
        } = req.body || {};

        if (!Array.isArray(candidates) || !candidates.length) {
            return res.status(400).json({ message: 'At least one approved candidate must be selected for submission' });
        }

        const bucket = await ensurePositionBucket(req.companyId, position, req.atsActor.userId);
        const seq = await SequenceCounter.getNextSequence(req.companyId, 'ATS_SUBMISSION');
        const submissionCode = `SUB-${String(seq).padStart(4, '0')}`;
        const portalAccessToken = crypto.randomBytes(24).toString('hex');
        const portalExpiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

        const candidateIds = candidates.map((c) => c.candidateId);
        const dbCandidates = await AtsCandidate.find({
            _id: { $in: candidateIds },
            companyId: req.companyId,
            positionId: position._id
        }).lean();

        const dbById = new Map(dbCandidates.map((c) => [String(c._id), c]));

        const toFiniteNumber = (val, fallback = 0) => {
            if (typeof val === 'number') return Number.isFinite(val) ? val : fallback;
            if (val === null || val === undefined || val === '') return fallback;
            const match = String(val).match(/-?\d+(\.\d+)?/);
            const parsed = match ? Number(match[0]) : NaN;
            return Number.isFinite(parsed) ? parsed : fallback;
        };

        const formattedEntries = candidates.map((entry) => {
            const base = dbById.get(String(entry.candidateId)) || {};
            return {
                candidateId: entry.candidateId,
                candidateName: entry.candidateName || base.candidateName || 'Candidate',
                email: entry.email !== undefined ? entry.email : (base.email || ''),
                phone: entry.phone !== undefined ? entry.phone : (base.phone || ''),
                totalExperience: toFiniteNumber(entry.totalExperience, toFiniteNumber(base.totalExperience, 0)),
                relevantExperience: toFiniteNumber(entry.relevantExperience, toFiniteNumber(base.relevantExperience, 0)),
                currentCompany: entry.currentCompany !== undefined ? entry.currentCompany : (base.currentCompany || ''),
                currentCTC: entry.currentCTC !== undefined ? entry.currentCTC : (base.currentCTC || ''),
                expectedCTC: entry.expectedCTC !== undefined ? entry.expectedCTC : (base.expectedCTC || ''),
                primarySkills: Array.isArray(entry.primarySkills) ? entry.primarySkills : (base.primarySkills || []),
                currentLocation: entry.currentLocation !== undefined ? entry.currentLocation : (base.currentLocation || ''),
                preferredLocation: entry.preferredLocation !== undefined ? entry.preferredLocation : (base.preferredLocation || ''),
                noticePeriod: entry.noticePeriod !== undefined ? entry.noticePeriod : (base.noticePeriod || ''),
                resumeUrl: base.resumeUrl || entry.resumeUrl || '',
                resumeFileName: base.resumeFileName || entry.resumeFileName || '',
                rateCardType: entry.rateCardType || 'Monthly',
                billingRate: entry.billingRate || '',
                proposedCTC: entry.proposedCTC || '',
                noticePeriodConfirmed: entry.noticePeriodConfirmed || entry.noticePeriod || base.noticePeriod || '',
                candidateAvailability: entry.candidateAvailability || entry.noticePeriodConfirmed || base.availabilityLabel || 'Immediate',
                additionalClientInfo: entry.additionalClientInfo || '',
                submissionComment: entry.submissionComment || submissionComments || '',
                tableValues: entry.tableValues && typeof entry.tableValues === 'object' ? entry.tableValues : null,
                clientStatus: 'Submitted to Client'
            };
        });

        const baseFrontend = String(process.env.FRONTEND_URL || 'http://localhost:5174').replace(/\/+$/, '');
        const portalUrl = `${baseFrontend}/recruitment/client-review/${portalAccessToken}`;

        const attachments = [];
        const safeCode = bucket.bucketCode || submissionCode;
        const zipFileName = `Candidate_CVs_${safeCode}.zip`;
        const excelFileName = `Candidate_Details_${safeCode}.xlsx`;
        const pdfFileName = `${safeCode}_${position.positionCode}_${formattedEntries.length}Candidates.pdf`;

        let emailPayload = null;
        if (channel === 'email' || channel === 'both') {
            if (!Array.isArray(toEmails) || !toEmails.length) {
                return res.status(400).json({ message: 'At least one recipient email (To) is required to send via email' });
            }

            if (includeZipBundle) {
                const zipBuffer = await generateZipResumesBuffer(formattedEntries);
                attachments.push({ filename: zipFileName, content: zipBuffer, contentType: 'application/zip' });
            }
            if (includeExcelSummary) {
                const xlsxBuffer = await generateExcelSummaryBuffer({
                    position,
                    bucketCode: bucket.bucketCode,
                    submissionCode,
                    candidates: formattedEntries,
                    selectedColumns
                });
                attachments.push({
                    filename: excelFileName,
                    content: xlsxBuffer,
                    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
                });
            }
            if (includePdfSummary) {
                const pdfBuffer = generateSimpleSummaryPdfBuffer({
                    position,
                    bucketCode: bucket.bucketCode,
                    submissionCode,
                    clientName,
                    candidates: formattedEntries
                });
                attachments.push({ filename: pdfFileName, content: pdfBuffer, contentType: 'application/pdf' });
            }
            if (Array.isArray(customAttachments) && customAttachments.length) {
                customAttachments.forEach((att) => {
                    if (att?.filename && att?.contentBase64) {
                        attachments.push({
                            filename: String(att.filename),
                            content: Buffer.from(String(att.contentBase64), 'base64'),
                            contentType: att.contentType || 'application/octet-stream'
                        });
                    }
                });
            }

            const finalSubject = emailSubject || `Shortlisted Candidates – ${position.title} (${bucket.bucketCode})`;
            const html = buildBrandedClientEmailHtml({
                submissionCode,
                bucketCode: bucket.bucketCode,
                position,
                clientName,
                customMessage: emailMessage,
                footerMessage: req.body?.footerMessage || '',
                candidates: formattedEntries,
                portalUrl: channel === 'both' ? portalUrl : '',
                attachmentsMeta: attachments,
                selectedColumns
            });

            emailPayload = {
                companyId: req.companyId,
                emailAccountId: emailAccountId || undefined,
                to: toEmails,
                cc: Array.isArray(ccEmails) && ccEmails.length ? ccEmails : undefined,
                bcc: Array.isArray(bccEmails) && bccEmails.length ? bccEmails : undefined,
                subject: finalSubject,
                html,
                text: emailMessage || `Shortlisted candidates for ${position.title} (${bucket.bucketCode})`,
                attachments,
                brandEmail: false,
                throwOnError: true
            };
        }

        const now = new Date();
        const submission = await AtsClientSubmission.create({
            companyId: req.companyId,
            submissionCode,
            positionId: position._id,
            bucketId: bucket._id,
            bucketCode: bucket.bucketCode,
            clientId: clientId || null,
            clientName,
            channel,
            templateKey,
            toEmails,
            ccEmails,
            bccEmails,
            emailSubject: emailSubject || `Shortlisted Candidates – ${position.title} (${bucket.bucketCode})`,
            emailMessage,
            footerMessage: req.body?.footerMessage || '',
            submissionComments,
            includeZipBundle,
            includeExcelSummary,
            includePdfSummary,
            generatedBundles: {
                zipFileName: includeZipBundle ? zipFileName : '',
                excelFileName: includeExcelSummary ? excelFileName : '',
                pdfFileName: includePdfSummary ? pdfFileName : ''
            },
            candidates: formattedEntries,
            portalAccessToken,
            portalExpiresAt,
            submittedByUserId: req.atsActor.userId,
            submittedByName: req.atsActor.name,
            submittedAt: now
        });

        // Update every submitted candidate's status to Submitted to Client + history
        for (const entry of formattedEntries) {
            const candDoc = await AtsCandidate.findOne({ _id: entry.candidateId, companyId: req.companyId });
            if (!candDoc) continue;
            const prevStatus = candDoc.atsStatus;
            candDoc.atsStatus = 'Submitted to Client';
            candDoc.latestClientSubmissionId = submission._id;
            candDoc.statusHistory.push({
                status: 'Submitted to Client',
                previousStatus: prevStatus,
                changedByName: req.atsActor.name,
                changedByRole: req.atsActor.atsRole,
                changedByUserId: req.atsActor.userId || null,
                comment: `Submitted to ${clientName} (${submissionCode}) via ${channel}`,
                changedAt: now
            });
            await candDoc.save();
        }

        await AtsBucket.updateOne(
            { _id: bucket._id },
            { $set: { lastClientSharedAt: now }, $inc: { totalClientSubmissions: 1 } }
        );

        await recordAtsActivity({
            companyId: req.companyId,
            positionId: position._id,
            submissionId: submission._id,
            action: 'CLIENT_SUBMISSION_SENT',
            description: `${req.atsActor.name} submitted ${formattedEntries.length} candidate(s) to ${clientName} (${submissionCode})`,
            actor: req.atsActor,
            metadata: { submissionCode, bucketCode: bucket.bucketCode, count: formattedEntries.length, channel }
        });

        await notifyUsers({
            io: req.app.get('io'),
            companyId: req.companyId,
            userIds: [position.positionOwnerId].filter(Boolean),
            title: `Candidates Submitted to ${clientName}`,
            message: `${formattedEntries.length} approved candidate(s) for ${position.title} (${position.positionCode}) were submitted to ${clientName}.`,
            type: 'Success',
            link: `/recruitment?tab=shared`,
            eventKey: 'ta_client_submitted',
            sendEmail: false
        });

        if (emailPayload) {
            setImmediate(() => {
                sendEmailForCompany(emailPayload).catch((err) => {
                    console.error('[sendToClient background email error]', {
                        message: err?.message,
                        code: err?.code,
                        status: err?.response?.status,
                        data: err?.response?.data
                    });
                });
            });
        }

        return res.status(201).json({
            submission,
            portalUrl
        });
    } catch (error) {
        const providerError = error.response?.data?.message || (typeof error.response?.data === 'string' ? error.response.data : undefined);
        console.error('[sendToClient error]', {
            message: error.message,
            code: error.code,
            status: error.response?.status,
            data: error.response?.data
        });
        return res.status(500).json({ message: providerError || error.message || 'Failed to send candidates to client' });
    }
};

const listClientSubmissions = async (req, res) => {
    try {
        const { positionId } = req.query;
        const filter = { companyId: req.companyId };
        if (positionId) filter.positionId = positionId;

        if (!['super_admin', 'recruitment_manager'].includes(req.atsActor.atsRole)) {
            const ownedIds = await AtsPosition.find({ companyId: req.companyId, positionOwnerId: req.atsActor.userId })
                .distinct('_id');
            filter.$or = [
                { positionId: { $in: ownedIds } },
                { submittedByUserId: req.atsActor.userId }
            ];
        }

        const submissions = await AtsClientSubmission.find(filter)
            .populate('positionId', 'title positionCode location clientName status')
            .sort({ submittedAt: -1 })
            .lean();

        return res.json({ submissions });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to load client submissions' });
    }
};

const downloadSubmissionBundle = async (req, res) => {
    try {
        const { submissionId, bundleType } = req.params;
        const submission = await AtsClientSubmission.findOne({ _id: submissionId, companyId: req.companyId })
            .populate('positionId', 'title positionCode')
            .lean();

        if (!submission) {
            return res.status(404).json({ message: 'Submission record not found' });
        }

        const position = submission.positionId || { title: 'Position', positionCode: 'POS' };
        const safeCode = submission.bucketCode || submission.submissionCode;

        if (bundleType === 'xlsx') {
            const buffer = await generateExcelSummaryBuffer({
                position,
                bucketCode: submission.bucketCode,
                submissionCode: submission.submissionCode,
                candidates: submission.candidates
            });
            res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
            res.setHeader('Content-Disposition', `attachment; filename="Candidate_Details_${safeCode}.xlsx"`);
            return res.send(buffer);
        }

        if (bundleType === 'zip') {
            const buffer = await generateZipResumesBuffer(submission.candidates);
            res.setHeader('Content-Type', 'application/zip');
            res.setHeader('Content-Disposition', `attachment; filename="Candidate_CVs_${safeCode}.zip"`);
            return res.send(buffer);
        }

        if (bundleType === 'pdf') {
            const buffer = generateSimpleSummaryPdfBuffer({
                position,
                bucketCode: submission.bucketCode,
                submissionCode: submission.submissionCode,
                clientName: submission.clientName,
                candidates: submission.candidates
            });
            res.setHeader('Content-Type', 'application/pdf');
            res.setHeader('Content-Disposition', `attachment; filename="${safeCode}_Summary.pdf"`);
            return res.send(buffer);
        }

        return res.status(400).json({ message: 'Unsupported bundle type. Use xlsx, zip, or pdf.' });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to generate bundle' });
    }
};

const getClientSubmissionByToken = async (req, res) => {
    try {
        const { token } = req.params;
        const submission = await AtsClientSubmission.findOne({ portalAccessToken: token })
            .populate('positionId', 'title positionCode location workMode employmentType jobDescription')
            .lean();

        if (!submission) {
            return res.status(404).json({ message: 'Client submission link not found' });
        }
        if (submission.portalExpiresAt && new Date(submission.portalExpiresAt).getTime() <= Date.now()) {
            return res.status(410).json({ message: 'This client review link has expired' });
        }

        return res.json({ submission });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to load client submission' });
    }
};

const submitClientFeedback = async (req, res) => {
    try {
        const { token, candidateId } = req.params;
        const { clientStatus, feedback = '', reviewerName = 'Client Reviewer' } = req.body || {};

        const validClientStatuses = [
            'Client Shortlisted',
            'Interview Scheduled',
            'Interview Completed',
            'Selected',
            'Offered',
            'Joined',
            'Client Rejected',
            'Dropped'
        ];
        if (!validClientStatuses.includes(clientStatus)) {
            return res.status(400).json({ message: 'Invalid client feedback status' });
        }

        const submission = await AtsClientSubmission.findOne({ portalAccessToken: token });
        if (!submission) {
            return res.status(404).json({ message: 'Client submission link not found' });
        }

        const entry = submission.candidates.find((c) => String(c.candidateId) === String(candidateId));
        if (!entry) {
            return res.status(404).json({ message: 'Candidate not found in this submission' });
        }

        const now = new Date();
        entry.clientStatus = clientStatus;
        entry.clientFeedback = String(feedback || '').trim();
        entry.clientFeedbackBy = String(reviewerName || 'Client').trim();
        entry.clientFeedbackAt = now;
        await submission.save();

        const candidate = await AtsCandidate.findOne({ _id: candidateId, companyId: submission.companyId });
        const position = await AtsPosition.findById(submission.positionId).lean();

        if (candidate) {
            const prevStatus = candidate.atsStatus;
            candidate.atsStatus = clientStatus;
            candidate.clientFeedback = {
                status: clientStatus,
                comment: entry.clientFeedback,
                updatedAt: now
            };
            candidate.statusHistory.push({
                status: clientStatus,
                previousStatus: prevStatus,
                changedByName: entry.clientFeedbackBy,
                changedByRole: 'client',
                comment: entry.clientFeedback || `Client marked as ${clientStatus}`,
                changedAt: now
            });
            await candidate.save();
        }

        await recordAtsActivity({
            companyId: submission.companyId,
            positionId: submission.positionId,
            candidateId,
            submissionId: submission._id,
            action: 'CLIENT_FEEDBACK_RECEIVED',
            description: `${entry.clientFeedbackBy} (${submission.clientName}) marked ${entry.candidateName} as ${clientStatus}`,
            actor: { actorType: 'client', name: entry.clientFeedbackBy },
            metadata: { clientStatus, feedback: entry.clientFeedback }
        });

        await notifyUsers({
            io: req.app.get('io'),
            companyId: submission.companyId,
            userIds: [position?.positionOwnerId, submission.submittedByUserId].filter(Boolean),
            title: `Client Feedback: ${entry.candidateName} (${clientStatus})`,
            message: `${submission.clientName} updated ${entry.candidateName} to "${clientStatus}" for ${position?.title || 'position'}.${entry.clientFeedback ? ` Feedback: ${entry.clientFeedback}` : ''}`,
            type: clientStatus === 'Client Rejected' ? 'Warning' : 'Success',
            link: `/recruitment?tab=shared`,
            eventKey: 'ta_client_feedback_received'
        });

        return res.json({ entry, message: 'Client feedback recorded' });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to record client feedback' });
    }
};

module.exports = {
    prepareClientSubmission,
    sendToClient,
    listClientSubmissions,
    downloadSubmissionBundle,
    getClientSubmissionByToken,
    submitClientFeedback
};
