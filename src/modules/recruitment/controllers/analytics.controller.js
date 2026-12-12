const AtsPosition = require('../models/atsPosition.model');
const AtsPositionAssignment = require('../models/atsPositionAssignment.model');
const AtsCandidate = require('../models/atsCandidate.model');
const AtsClientSubmission = require('../models/atsClientSubmission.model');
const AtsActivityLog = require('../models/atsActivityLog.model');
const { notifyUsers } = require('../services/recruitmentNotification.service');
const { recordAtsActivity } = require('../utils/atsAudit');
const { ATS_CANDIDATE_STATUSES } = require('../models/atsCandidate.model');

const updateCandidatePipelineStatus = async (req, res) => {
    try {
        const { candidateId } = req.params;
        const { atsStatus, comment = '', interviewDate = null } = req.body || {};

        if (!ATS_CANDIDATE_STATUSES.includes(atsStatus)) {
            return res.status(400).json({ message: 'Invalid pipeline status' });
        }

        const candidate = await AtsCandidate.findOne({ _id: candidateId, companyId: req.companyId });
        if (!candidate) {
            return res.status(404).json({ message: 'Candidate not found' });
        }

        const position = await AtsPosition.findOne({ _id: candidate.positionId, companyId: req.companyId });
        const prevStatus = candidate.atsStatus;
        const now = new Date();

        candidate.atsStatus = atsStatus;
        if (atsStatus === 'Approved') {
            candidate.reviewDecision = 'Approved';
            candidate.isInApprovedBucket = true;
            candidate.bucketAddedAt = candidate.bucketAddedAt || now;
        } else if (atsStatus === 'Rejected') {
            candidate.reviewDecision = 'Rejected';
            candidate.isInApprovedBucket = false;
        } else if (atsStatus === 'On Hold') {
            candidate.reviewDecision = 'On Hold';
        }

        if (interviewDate) {
            candidate.clientFeedback = {
                ...(candidate.clientFeedback?.toObject ? candidate.clientFeedback.toObject() : candidate.clientFeedback || {}),
                interviewDate: new Date(interviewDate),
                updatedAt: now
            };
        }

        candidate.statusHistory.push({
            status: atsStatus,
            previousStatus: prevStatus,
            changedByName: req.atsActor.name,
            changedByRole: req.atsActor.atsRole,
            changedByUserId: req.atsActor.userId || null,
            comment: String(comment || '').trim() || `Pipeline stage updated to ${atsStatus}`,
            changedAt: now
        });

        await candidate.save();

        await recordAtsActivity({
            companyId: req.companyId,
            positionId: candidate.positionId,
            candidateId: candidate._id,
            action: 'PIPELINE_STATUS_UPDATED',
            description: `${req.atsActor.name} updated ${candidate.candidateName} from ${prevStatus} to ${atsStatus}`,
            actor: req.atsActor,
            metadata: { prevStatus, atsStatus, comment }
        });

        if (atsStatus === 'Interview Scheduled' && position) {
            await notifyUsers({
                io: req.app.get('io'),
                companyId: req.companyId,
                userIds: [position.positionOwnerId, candidate.submittedByUserId].filter(Boolean),
                title: `Interview Scheduled: ${candidate.candidateName}`,
                message: `Interview scheduled for ${candidate.candidateName} (${position.title})${interviewDate ? ` on ${new Date(interviewDate).toLocaleString()}` : ''}.`,
                type: 'Interview',
                link: `/recruitment/positions/${position._id}/review`,
                eventKey: 'ta_interview_scheduled'
            });
        }

        const obj = candidate.toObject();
        delete obj.resumeRawText;
        return res.json({ candidate: obj });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to update pipeline status' });
    }
};

const getRecruitmentAnalytics = async (req, res) => {
    try {
        const companyId = req.companyId;

        const [positions, candidates, assignments, submissions, recentLogs] = await Promise.all([
            AtsPosition.find({ companyId })
                .populate('positionOwnerId', 'firstName lastName email')
                .lean(),
            AtsCandidate.find({ companyId })
                .select('positionId atsStatus reviewDecision isInApprovedBucket submittedByType submittedByUserId submittedByVendorId submittedByName submittedByCode submittedByOrg submittedAt aiScreening.matchScore')
                .lean(),
            AtsPositionAssignment.find({ companyId, status: 'active' }).lean(),
            AtsClientSubmission.find({ companyId }).select('positionId clientName candidates submittedAt').lean(),
            AtsActivityLog.find({ companyId }).sort({ createdAt: -1 }).limit(30).lean()
        ]);

        const activePositions = positions.filter((p) => p.status === 'Active');
        const totalOpenPositions = activePositions.reduce((sum, p) => sum + Math.max(0, Number(p.openPositions || 1) - Number(p.filledPositions || 0)), 0);

        const statusBreakdown = {};
        ATS_CANDIDATE_STATUSES.forEach((st) => { statusBreakdown[st] = 0; });

        let pendingResumeReviews = 0;
        let approvedCandidates = 0;
        let rejectedCandidates = 0;
        let clientSubmissionsCount = 0;
        let clientShortlistedCount = 0;
        let interviewPipelineCount = 0;
        let selectedCandidatesCount = 0;

        candidates.forEach((c) => {
            if (statusBreakdown[c.atsStatus] !== undefined) {
                statusBreakdown[c.atsStatus] += 1;
            }
            if (['Resume Received', 'Under Review'].includes(c.atsStatus) || ['Pending', 'Info Requested'].includes(c.reviewDecision)) {
                pendingResumeReviews += 1;
            }
            if (c.isInApprovedBucket || c.atsStatus === 'Approved') {
                approvedCandidates += 1;
            }
            if (c.atsStatus === 'Rejected' || c.reviewDecision === 'Rejected') {
                rejectedCandidates += 1;
            }
            if (['Submitted to Client', 'Client Shortlisted', 'Interview Scheduled', 'Interview Completed', 'Selected', 'Offered', 'Joined', 'Client Rejected'].includes(c.atsStatus)) {
                clientSubmissionsCount += 1;
            }
            if (['Client Shortlisted', 'Interview Scheduled', 'Interview Completed', 'Selected', 'Offered', 'Joined'].includes(c.atsStatus)) {
                clientShortlistedCount += 1;
            }
            if (['Interview Scheduled', 'Interview Completed'].includes(c.atsStatus)) {
                interviewPipelineCount += 1;
            }
            if (['Selected', 'Offered', 'Joined'].includes(c.atsStatus)) {
                selectedCandidatesCount += 1;
            }
        });

        // Vendor & Recruiter Performance Aggregation
        const vendorMap = new Map();
        const recruiterMap = new Map();

        candidates.forEach((c) => {
            const isVendor = c.submittedByType === 'external_vendor' || Boolean(c.submittedByVendorId);
            const targetMap = isVendor ? vendorMap : recruiterMap;
            const key = String(c.submittedByVendorId || c.submittedByUserId || c.submittedByName || 'Unknown');

            if (!targetMap.has(key)) {
                targetMap.set(key, {
                    id: key,
                    name: c.submittedByName || 'Unknown',
                    code: c.submittedByCode || '',
                    organization: c.submittedByOrg || '',
                    totalSubmitted: 0,
                    approved: 0,
                    rejected: 0,
                    clientShortlisted: 0,
                    selected: 0,
                    conversionRate: 0
                });
            }

            const rec = targetMap.get(key);
            rec.totalSubmitted += 1;
            if (c.isInApprovedBucket || ['Approved', 'Submitted to Client', 'Client Shortlisted', 'Interview Scheduled', 'Interview Completed', 'Selected', 'Offered', 'Joined'].includes(c.atsStatus)) {
                rec.approved += 1;
            }
            if (c.atsStatus === 'Rejected' || c.reviewDecision === 'Rejected') {
                rec.rejected += 1;
            }
            if (['Client Shortlisted', 'Interview Scheduled', 'Interview Completed', 'Selected', 'Offered', 'Joined'].includes(c.atsStatus)) {
                rec.clientShortlisted += 1;
            }
            if (['Selected', 'Offered', 'Joined'].includes(c.atsStatus)) {
                rec.selected += 1;
            }
        });

        const finalizePerf = (map) => Array.from(map.values())
            .map((row) => ({
                ...row,
                conversionRate: row.totalSubmitted > 0 ? Math.round((row.approved / row.totalSubmitted) * 100) : 0
            }))
            .sort((a, b) => b.totalSubmitted - a.totalSubmitted);

        // Position-wise Statistics
        const assignByPos = new Map();
        assignments.forEach((a) => {
            const k = String(a.positionId);
            if (!assignByPos.has(k)) assignByPos.set(k, []);
            assignByPos.get(k).push({
                name: a.assigneeName,
                code: a.assigneeCode,
                roleType: a.roleType
            });
        });

        const posStats = positions.map((pos) => {
            const pCands = candidates.filter((c) => String(c.positionId) === String(pos._id));
            const pSubs = submissions.filter((s) => String(s.positionId) === String(pos._id));
            const sentCount = pCands.filter((c) => ['Submitted to Client', 'Client Shortlisted', 'Interview Scheduled', 'Interview Completed', 'Selected', 'Offered', 'Joined', 'Client Rejected'].includes(c.atsStatus)).length;
            const approvedCount = pCands.filter((c) => c.isInApprovedBucket || ['Approved', 'Submitted to Client', 'Client Shortlisted', 'Interview Scheduled', 'Interview Completed', 'Selected', 'Offered', 'Joined'].includes(c.atsStatus)).length;
            const rejectedCount = pCands.filter((c) => c.atsStatus === 'Rejected' || c.reviewDecision === 'Rejected').length;
            const selectedCount = pCands.filter((c) => ['Selected', 'Offered', 'Joined'].includes(c.atsStatus)).length;

            const feedbackCount = pSubs.reduce((acc, s) => acc + (s.candidates || []).filter((e) => e.clientFeedback).length, 0);

            return {
                _id: pos._id,
                positionCode: pos.positionCode,
                title: pos.title,
                status: pos.status,
                clientName: pos.clientName || 'Internal',
                ownerName: pos.positionOwnerId
                    ? [pos.positionOwnerId.firstName, pos.positionOwnerId.lastName].filter(Boolean).join(' ')
                    : 'Unassigned',
                openPositions: pos.openPositions || 1,
                assignedTeam: assignByPos.get(String(pos._id)) || [],
                totalResumes: pCands.length,
                approved: approvedCount,
                rejected: rejectedCount,
                sentToClient: sentCount,
                clientFeedbackCount: feedbackCount,
                selected: selectedCount
            };
        });

        return res.json({
            kpis: {
                totalActivePositions: activePositions.length,
                totalOpenPositions,
                totalResumesReceived: candidates.length,
                pendingResumeReviews,
                approvedCandidates,
                rejectedCandidates,
                clientSubmissions: clientSubmissionsCount,
                clientShortlistedCandidates: clientShortlistedCount,
                interviewPipeline: interviewPipelineCount,
                selectedCandidates: selectedCandidatesCount
            },
            pipelineBreakdown: ATS_CANDIDATE_STATUSES.map((status) => ({
                status,
                count: statusBreakdown[status] || 0
            })),
            vendorPerformance: finalizePerf(vendorMap),
            recruiterPerformance: finalizePerf(recruiterMap),
            positionAnalytics: posStats,
            recentActivity: recentLogs
        });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to compute recruitment analytics' });
    }
};

module.exports = {
    updateCandidatePipelineStatus,
    getRecruitmentAnalytics
};
