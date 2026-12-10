require('dotenv').config();
const mongoose = require('mongoose');
const HelpdeskQuery = require('../src/modules/helpdesk/helpdeskQuery.model');
const User = require('../src/modules/user/user.model');
const Attendance = require('../src/modules/attendance/model/attendance.model');
const PublicApplication = require('../src/modules/talent-acquisition/model/publicApplication.model');
const { HiringRequest } = require('../src/modules/talent-acquisition/model/hiringRequest.model');
const WorkLog = require('../src/modules/timesheet/workLog.model');
const Company = require('../src/modules/company/company.model');
const Reimbursement = require('../src/modules/reimbursement/reimbursement.model');
const Announcement = require('../src/modules/announcement/announcement.model');

async function addPerformanceIndexes() {
    try {
        await mongoose.connect(process.env.MONGO_URI);

        const indexesToEnsure = [
            {
                model: HelpdeskQuery,
                spec: { status: 1, createdAt: 1 },
                options: { name: 'status_1_createdAt_1' }
            },
            {
                model: HelpdeskQuery,
                spec: { companyId: 1, status: 1, createdAt: -1 },
                options: { name: 'companyId_1_status_1_createdAt_-1' }
            },
            {
                model: User,
                spec: { companyId: 1, roles: 1, isActive: 1 },
                options: { name: 'companyId_1_roles_1_isActive_1' }
            },
            {
                model: User,
                spec: { email: 1, isActive: 1 },
                options: { name: 'email_1_isActive_1' }
            },
            {
                model: Attendance,
                spec: { date: 1, clockIn: 1, clockOut: 1 },
                options: { name: 'date_1_clockIn_1_clockOut_1' }
            },
            {
                model: Attendance,
                spec: { clockOut: 1, attendanceMode: 1, clockIn: 1 },
                options: { name: 'clockOut_1_attendanceMode_1_clockIn_1' }
            },
            {
                model: PublicApplication,
                spec: { email: 1, createdAt: -1 },
                options: { name: 'email_1_createdAt_-1' }
            },
            {
                model: PublicApplication,
                spec: { applicantId: 1, createdAt: -1 },
                options: { name: 'applicantId_1_createdAt_-1' }
            },
            {
                model: PublicApplication,
                spec: { mobile: 1 },
                options: { name: 'mobile_1' }
            },
            {
                model: PublicApplication,
                spec: { companyId: 1, reviewStatus: 1, createdAt: -1 },
                options: { name: 'companyId_1_reviewStatus_1_createdAt_-1' }
            },
            {
                model: HiringRequest,
                spec: { isPublic: 1, isDeleted: 1, status: 1, createdAt: -1 },
                options: { name: 'isPublic_1_isDeleted_1_status_1_createdAt_-1' }
            },
            {
                model: HiringRequest,
                spec: { isResourceGatewayPublic: 1, isDeleted: 1, status: 1, createdAt: -1 },
                options: { name: 'isResourceGatewayPublic_1_isDeleted_1_status_1_createdAt_-1' }
            },
            {
                model: WorkLog,
                spec: { discussion: 1, isDeleted: 1 },
                options: { name: 'discussion_1_isDeleted_1' }
            },
            {
                model: WorkLog,
                spec: { project: 1, isDeleted: 1 },
                options: { name: 'project_1_isDeleted_1' }
            },
            {
                model: Company,
                spec: { name: 1 },
                options: { name: 'name_1_ci', collation: { locale: 'en', strength: 2 } }
            },
            {
                model: Reimbursement,
                spec: { companyId: 1, employee: 1, isDeleted: 1, createdAt: -1 },
                options: { name: 'companyId_1_employee_1_isDeleted_1_createdAt_-1' }
            },
            {
                model: Announcement,
                spec: { companyId: 1, isDeleted: 1, status: 1, pinned: -1, publishedAt: -1, createdAt: -1 },
                options: { name: 'companyId_1_isDeleted_1_status_1_feed' }
            }
        ];

        for (const { model, spec, options } of indexesToEnsure) {
            await model.collection.createIndex(spec, options);
            console.log(`[INDEX] Ensured ${model.collection.collectionName}: ${JSON.stringify(spec)}`);
        }

        console.log('[INDEX] Performance indexes created successfully.');
    } catch (error) {
        console.error('[INDEX] Failed to create performance indexes:', error);
        process.exitCode = 1;
    } finally {
        await mongoose.connection.close();
    }
}

addPerformanceIndexes();
