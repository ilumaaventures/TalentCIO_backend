const axios = require('axios');
const AtsIntegrationConfig = require('../models/atsIntegrationConfig.model');
const { decrypt } = require('../../../common/utils/encryption');

const buildLinkedInPostText = (position, companyName = 'TalentCIO') => {
    const skills = (position.requiredSkills || []).slice(0, 8).join(', ');
    const exp = position.experienceText || (position.experienceMax
        ? `${position.experienceMin || 0} - ${position.experienceMax} Years`
        : `${position.experienceMin || 0}+ Years`);
    const lines = [
        `We are hiring: ${position.title} (${position.positionCode}) at ${companyName}!`,
        position.location ? `Location: ${position.location} (${position.workMode || 'Onsite'})` : '',
        `Employment Type: ${position.employmentType || 'Full-time'} | Experience: ${exp}`,
        skills ? `Key Skills: ${skills}` : '',
        position.openPositions > 1 ? `Openings: ${position.openPositions}` : '',
        '',
        String(position.jobDescription || '').slice(0, 500)
    ].filter(Boolean);

    return lines.join('\n');
};

/**
 * Publishes or updates multi-channel job visibility (Internal, Resource Gateway, LinkedIn, Draft, Pause, Close).
 */
const applyPublishingChannels = async ({ position, channels = {}, company = null }) => {
    const now = new Date();
    const nextPublishing = { ...(position.publishing?.toObject ? position.publishing.toObject() : position.publishing || {}) };
    const results = { linkedin: null };

    if (channels.action === 'draft') {
        position.status = 'Draft';
        nextPublishing.internal = false;
        nextPublishing.resourceGateway = false;
        nextPublishing.linkedin = false;
        position.publishing = nextPublishing;
        return { position, results };
    }

    if (channels.action === 'pause' || channels.action === 'unpublish') {
        position.status = 'Paused';
        position.pausedAt = now;
        nextPublishing.internal = false;
        nextPublishing.resourceGateway = false;
        if (nextPublishing.linkedin) {
            nextPublishing.linkedin = false;
            nextPublishing.linkedinStatus = 'unpublished';
        }
        position.publishing = nextPublishing;
        return { position, results };
    }

    if (channels.action === 'close') {
        position.status = 'Closed';
        position.closedAt = now;
        nextPublishing.internal = false;
        nextPublishing.resourceGateway = false;
        if (nextPublishing.linkedin) {
            nextPublishing.linkedin = false;
            nextPublishing.linkedinStatus = 'unpublished';
        }
        position.publishing = nextPublishing;
        return { position, results };
    }

    const wantsInternal = channels.internal !== undefined ? Boolean(channels.internal) : Boolean(nextPublishing.internal);
    const wantsRG = channels.resourceGateway !== undefined ? Boolean(channels.resourceGateway) : Boolean(nextPublishing.resourceGateway);
    const wantsLinkedIn = channels.linkedin !== undefined ? Boolean(channels.linkedin) : Boolean(nextPublishing.linkedin);

    nextPublishing.internal = wantsInternal;
    if (wantsInternal && !nextPublishing.internalPublishedAt) {
        nextPublishing.internalPublishedAt = now;
    }

    nextPublishing.resourceGateway = wantsRG;
    if (wantsRG && !nextPublishing.resourceGatewayPublishedAt) {
        nextPublishing.resourceGatewayPublishedAt = now;
    }

    nextPublishing.linkedin = wantsLinkedIn;
    nextPublishing.linkedinPostText = buildLinkedInPostText(position, company?.name || 'TalentCIO');

    if (wantsLinkedIn) {
        const integration = position.companyId
            ? await AtsIntegrationConfig.findOne({ companyId: position.companyId }).lean()
            : null;
        const li = integration?.linkedin || {};
        const token = li.accessTokenEncrypted ? decrypt(li.accessTokenEncrypted) : '';

        if (li.connected && token && li.organizationUrn) {
            try {
                const payload = {
                    author: li.organizationUrn,
                    lifecycleState: 'PUBLISHED',
                    specificContent: {
                        'com.linkedin.ugc.ShareContent': {
                            shareCommentary: { text: nextPublishing.linkedinPostText },
                            shareMediaCategory: 'NONE'
                        }
                    },
                    visibility: { 'com.linkedin.ugc.MemberNetworkVisibility': 'PUBLIC' }
                };

                const resp = await axios.post('https://api.linkedin.com/v2/ugcPosts', payload, {
                    timeout: 15000,
                    headers: {
                        Authorization: `Bearer ${token}`,
                        'X-Restli-Protocol-Version': '2.0.0',
                        'Content-Type': 'application/json'
                    }
                });

                const postId = resp.headers?.['x-restli-id'] || resp.data?.id || '';
                nextPublishing.linkedinJobId = postId;
                nextPublishing.linkedinStatus = 'published';
                nextPublishing.linkedinPublishedAt = now;
                nextPublishing.linkedinError = '';
                if (postId) {
                    nextPublishing.linkedinPostUrl = `https://www.linkedin.com/feed/update/${postId}`;
                }
                results.linkedin = { status: 'published', postId };
            } catch (err) {
                nextPublishing.linkedinStatus = 'failed';
                nextPublishing.linkedinError = err.response?.data?.message || err.message;
                results.linkedin = { status: 'failed', error: nextPublishing.linkedinError };
            }
        } else {
            nextPublishing.linkedinStatus = 'pending_oauth';
            nextPublishing.linkedinError = 'LinkedIn integration is not connected. Formatted post text generated for manual sharing.';
            results.linkedin = { status: 'pending_oauth', postText: nextPublishing.linkedinPostText };
        }
    } else if (channels.linkedin === false && nextPublishing.linkedinStatus === 'published') {
        nextPublishing.linkedinStatus = 'unpublished';
    }

    if (wantsInternal || wantsRG || wantsLinkedIn || channels.action === 'publish') {
        position.status = 'Active';
        if (!position.publishedAt) position.publishedAt = now;
    }

    position.publishing = nextPublishing;
    return { position, results };
};

module.exports = {
    buildLinkedInPostText,
    applyPublishingChannels
};
