const cron = require('node-cron');
const AtsVendorAccess = require('../models/atsVendorAccess.model');
const AtsPositionAssignment = require('../models/atsPositionAssignment.model');
const AtsPosition = require('../models/atsPosition.model');
const { notifyUsers } = require('../services/recruitmentNotification.service');

const startAtsAccessExpiryCron = (app) => {
    // Runs daily at 01:15 IST to expire temporary vendor/recruiter access & warn 48h prior
    return cron.schedule('15 1 * * *', async () => {
        try {
            const now = new Date();
            const warningThreshold = new Date(now.getTime() + 48 * 60 * 60 * 1000);
            const io = app ? app.get('io') : null;

            // 1. Expire elapsed temporary vendor access accounts
            await AtsVendorAccess.updateMany(
                {
                    status: 'active',
                    accessType: 'temporary',
                    expiresAt: { $lte: now }
                },
                { $set: { status: 'expired' } }
            );

            // 2. Expire elapsed temporary position assignments
            await AtsPositionAssignment.updateMany(
                {
                    status: 'active',
                    accessType: 'temporary',
                    expiresAt: { $lte: now }
                },
                { $set: { status: 'expired' } }
            );

            // 3. Send 48-hour expiry warning for vendor access accounts
            const expiringVendors = await AtsVendorAccess.find({
                status: 'active',
                accessType: 'temporary',
                expiresAt: { $gt: now, $lte: warningThreshold },
                expiryWarningSentAt: null
            }).lean();

            for (const v of expiringVendors) {
                await notifyUsers({
                    io,
                    companyId: v.companyId,
                    userIds: v.createdBy ? [v.createdBy] : [],
                    externalEmails: [{ email: v.email, name: v.name, link: '/recruitment/vendor-login' }],
                    title: `Access Expiring Soon: ${v.name} (${v.accessCode})`,
                    message: `Temporary recruitment access for ${v.name} (${v.accessCode}) expires on ${new Date(v.expiresAt).toDateString()}.`,
                    type: 'Warning',
                    link: '/recruitment?tab=vendors',
                    eventKey: 'ta_access_expiring'
                });
                await AtsVendorAccess.updateOne({ _id: v._id }, { $set: { expiryWarningSentAt: now } });
            }

            // 4. Send 48-hour expiry warning for temporary position assignments
            const expiringAssignments = await AtsPositionAssignment.find({
                status: 'active',
                accessType: 'temporary',
                expiresAt: { $gt: now, $lte: warningThreshold },
                expiryWarningSentAt: null
            }).lean();

            for (const a of expiringAssignments) {
                const pos = await AtsPosition.findById(a.positionId).select('title positionCode positionOwnerId').lean();
                await notifyUsers({
                    io,
                    companyId: a.companyId,
                    userIds: [pos?.positionOwnerId, a.userId].filter(Boolean),
                    externalEmails: a.roleType === 'external_vendor' && a.assigneeEmail
                        ? [{ email: a.assigneeEmail, name: a.assigneeName }]
                        : [],
                    title: `Position Access Expiring: ${a.assigneeName}`,
                    message: `${a.assigneeName}'s temporary assignment to ${pos?.title || 'position'} expires on ${new Date(a.expiresAt).toDateString()}.`,
                    type: 'Warning',
                    link: pos ? `/recruitment/positions/${pos._id}/review` : '/recruitment',
                    eventKey: 'ta_access_expiring'
                });
                await AtsPositionAssignment.updateOne({ _id: a._id }, { $set: { expiryWarningSentAt: now } });
            }
        } catch (error) {
            console.error('[ATS Access Expiry Cron] Error:', error.message);
        }
    });
};

module.exports = { startAtsAccessExpiryCron };
