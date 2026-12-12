const Notification = require('../../notification/notification.model');
const User = require('../../user/user.model');
const Company = require('../../company/company.model');
const { sendEmailForCompany } = require('../../../services/companyEmailService');
const NotificationService = require('../../../services/notificationService');

const escapeHtml = (value = '') => String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const buildRecruitmentEmailHtml = ({ title, greetingName = 'Team', bodyLines = [], actionUrl = '', actionLabel = 'Open Recruitment Hub', origin = '', subdomain = '' }) => {
    const fullActionUrl = actionUrl
        ? NotificationService.resolveRelativeAppLink(actionUrl, origin, subdomain)
        : '';

    const paragraphs = bodyLines.map((line) => `<p style="margin:0 0 10px 0;">${escapeHtml(line)}</p>`).join('');

    return `
    <div style="font-family:Arial,sans-serif;font-size:14px;color:#0f172a;line-height:1.6;">
      <p style="margin:0 0 12px 0;">Hi ${escapeHtml(greetingName)},</p>
      ${paragraphs}
      ${fullActionUrl ? `<p style="margin:14px 0 0 0;"><a href="${escapeHtml(fullActionUrl)}" style="color:#4f46e5;font-weight:600;">${escapeHtml(actionLabel)}</a> (${escapeHtml(fullActionUrl)})</p>` : ''}
    </div>`;
};

/**
 * Persists an in-app Notification, emits Socket.IO 'notification' to the user's room,
 * and sends a company-branded email alert.
 */
const notifyUsers = async ({ io = null, companyId, origin = '', userIds = [], externalEmails = [], title, message, type = 'Info', link = '/recruitment', eventKey = 'recruitment_event', emailLines = [], sendEmail = true }) => {
    const uniqueUserIds = [...new Set((userIds || []).map((id) => String(id || '').trim()).filter(Boolean))];
    const createdNotifications = [];
    const companyDoc = companyId ? await Company.findById(companyId).select('subdomain').lean() : null;
    const subdomain = companyDoc?.subdomain || '';

    if (uniqueUserIds.length) {
        const users = await User.find({ _id: { $in: uniqueUserIds }, isActive: { $ne: false } })
            .select('firstName lastName email')
            .lean();

        for (const u of users) {
            try {
                const doc = await Notification.create({
                    user: u._id,
                    companyId,
                    title,
                    message,
                    type,
                    link,
                    metadata: { source: 'recruitment_ats', eventKey }
                });
                createdNotifications.push(doc);

                if (io) {
                    io.to(String(u._id)).emit('notification', doc);
                }

                if (sendEmail && u.email) {
                    const userName = [u.firstName, u.lastName].filter(Boolean).join(' ') || 'Team Member';
                    await sendEmailForCompany({
                        companyId,
                        to: u.email,
                        subject: `[TalentCIO Recruitment] ${title}`,
                        html: buildRecruitmentEmailHtml({
                            title,
                            greetingName: userName,
                            bodyLines: emailLines.length ? emailLines : [message],
                            actionUrl: link,
                            origin,
                            subdomain
                        }),
                        text: `${title}\n\n${message}`,
                        brandEmail: false
                    }).catch((err) => console.warn('[Recruitment Notify Email]', err.message));
                }
            } catch (err) {
                console.warn('[Recruitment Notify]', err.message);
            }
        }
    }

    if (sendEmail) {
        for (const ext of (externalEmails || [])) {
            if (!ext?.email) continue;
            await sendEmailForCompany({
                companyId,
                to: ext.email,
                subject: `[TalentCIO Recruitment] ${title}`,
                html: buildRecruitmentEmailHtml({
                    title,
                    greetingName: ext.name || 'Partner',
                    bodyLines: emailLines.length ? emailLines : [message],
                    actionUrl: ext.link || '/recruitment/vendor-login',
                    actionLabel: ext.actionLabel || 'Open Vendor Portal',
                    origin,
                    subdomain
                }),
                text: `${title}\n\n${message}`,
                brandEmail: false
            }).catch((err) => console.warn('[Recruitment Notify External]', err.message));
        }
    }

    return createdNotifications;
};

const sendRequisitionResumeAddedEmail = async ({
    companyId,
    requisitionTitle = '',
    requisitionCode = '',
    notificationSettings = {},
    count = 0,
    uploadedByName = 'Recruiter',
    link = '/ta'
}) => {
    const recipientEmail = String(notificationSettings?.recipientEmail || '').trim();
    if (!notificationSettings?.enabled || !recipientEmail || !count) return false;

    const { emailAccountId } = await NotificationService.getEmailPreferenceForEvent(companyId, 'ta_resume_added');
    const reqLabel = requisitionCode ? `${requisitionTitle} (${requisitionCode})` : requisitionTitle;
    const isBulk = count > 1;
    const title = isBulk
        ? `${count} New Candidates Added — ${reqLabel}`
        : `New Resume Added — ${reqLabel}`;
    const summary = isBulk
        ? `${uploadedByName} added ${count} candidates in a bulk upload to ${reqLabel}.`
        : `${uploadedByName} added 1 new candidate/resume to ${reqLabel}.`;

    const companyDoc = companyId ? await Company.findById(companyId).select('subdomain').lean() : null;
    const subdomain = companyDoc?.subdomain || '';

    await sendEmailForCompany({
        companyId,
        emailAccountId,
        to: recipientEmail,
        subject: title,
        html: buildRecruitmentEmailHtml({
            title,
            greetingName: 'Team',
            bodyLines: [
                summary,
                `Requisition: ${reqLabel}`,
                `Total Candidates Added: ${count}`
            ],
            actionUrl: link,
            actionLabel: 'View Requisition',
            subdomain
        }),
        text: `${title}\n\n${summary}\nTotal Candidates Added: ${count}`,
        brandEmail: false
    }).catch((err) => console.warn('[Requisition Resume Notification Email]', err.message));

    return true;
};

module.exports = {
    notifyUsers,
    sendRequisitionResumeAddedEmail,
    buildRecruitmentEmailHtml
};
