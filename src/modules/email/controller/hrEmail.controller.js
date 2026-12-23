const axios = require('axios');
const mongoose = require('mongoose');
const User = require('../../user/user.model');
const EmployeeProfile = require('../../dossier/employeeProfile.model');
const EmailTemplate = require('../model/emailTemplate.model');
const HREmailLog = require('../model/hrEmailLog.model');
const Company = require('../../company/company.model');
const { cloudinary } = require('../../../config/cloudinary');
const { extractPublicIdFromUrl } = require('../../../utils/cloudinaryHelper');
const { syncDocumentSubmissionStatus } = require('../../dossier/dossierUtils');
const {
    PLATFORM_EMAIL_ACCOUNT_ID,
    getCompanyEmailSettings,
    sendEmailForCompany
} = require('../../../services/companyEmailService');
const {
    GENERAL_EMAIL_TEMPLATE_PLACEHOLDERS,
    renderTemplateBody,
    resolveTemplate,
    validateTemplateSyntax
} = require('../templateResolver');

const ALLOWED_DOSSIER_CATEGORIES = new Set([
    'Resume',
    'ID Proof',
    'Education',
    'Employment',
    'Payslips',
    'Bank',
    'Relieving Letter',
    'Other',
    'Custom Files'
]);
const MAX_ATTACHMENTS = 5;
const DOSSIER_CATEGORY_STORAGE_MAP = {
    'Custom Files': 'Other'
};

const escapeRegex = (value = '') => String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const formatDate = (value) => {
    if (!value) return '';

    try {
        return new Date(value).toLocaleDateString('en-IN', {
            day: '2-digit',
            month: 'short',
            year: 'numeric'
        });
    } catch (error) {
        return '';
    }
};

const sanitizeFileName = (value = '', fallback = 'attachment') => {
    const trimmedValue = String(value || '').trim();
    return (trimmedValue || fallback).replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_');
};

const parseJsonArray = (value, fieldName) => {
    if (!value) return [];

    try {
        const parsed = typeof value === 'string' ? JSON.parse(value) : value;
        if (!Array.isArray(parsed)) {
            throw new Error(`${fieldName} must be an array`);
        }
        return parsed;
    } catch (error) {
        throw new Error(`${fieldName} must be a valid JSON array`);
    }
};

const resolveProfileStorageCategory = (category = '') => (
    DOSSIER_CATEGORY_STORAGE_MAP[String(category || '').trim()] || String(category || '').trim()
);

const isRevisedLetterDoc = (doc = {}) => {
    const title = String(doc?.title || '').toLowerCase();
    const fileName = String(doc?.fileName || '').toLowerCase();
    return title.includes('revised offer letter')
        || title.includes('revision offer letter')
        || fileName.includes('revised_offer_letter');
};

const resolveRecipientEmail = (user, profile) => (
    String(
        profile?.contact?.workEmail
        || profile?.contact?.personalEmail
        || user?.email
        || ''
    ).trim()
);

const buildTemplateData = ({ user, profile, company }) => ({
    firstName: user?.firstName || '',
    lastName: user?.lastName || '',
    fullName: `${user?.firstName || ''} ${user?.lastName || ''}`.trim(),
    email: user?.email || '',
    workEmail: profile?.contact?.workEmail || user?.email || '',
    mobile: profile?.contact?.mobileNumber || '',
    phoneNumber: profile?.contact?.mobileNumber || '',
    designation: profile?.employment?.designation || user?.designation || '',
    jobTitle: profile?.employment?.designation || user?.designation || '',
    department: profile?.employment?.department || user?.department || '',
    employeeCode: user?.employeeCode || '',
    joiningDate: formatDate(profile?.employment?.joiningDate || user?.joiningDate),
    companyName: company?.name || '',
    location: profile?.employment?.branch || user?.workLocation || '',
    currentYear: String(new Date().getFullYear()),
    currentDate: new Date().toLocaleDateString('en-US', { month: 'long', day: '2-digit', year: 'numeric' }),
    managerName: '',
    managerEmail: ''
});

const getEmailAccountSnapshot = async (companyId, requestedEmailAccountId) => {
    const settings = await getCompanyEmailSettings(companyId);
    const requestedId = String(requestedEmailAccountId || '').trim();
    const defaultAccountId = String(settings?.defaultAccountId || PLATFORM_EMAIL_ACCOUNT_ID);
    const accountIdToUse = requestedId || defaultAccountId || PLATFORM_EMAIL_ACCOUNT_ID;

    if (accountIdToUse === PLATFORM_EMAIL_ACCOUNT_ID) {
        return {
            emailAccountId: PLATFORM_EMAIL_ACCOUNT_ID,
            emailAccountLabel: 'TalentCIO Platform'
        };
    }

    const selectedAccount = (settings?.accounts || []).find((account) => String(account?._id || '') === accountIdToUse);
    if (!selectedAccount) {
        return {
            emailAccountId: accountIdToUse,
            emailAccountLabel: accountIdToUse
        };
    }

    return {
        emailAccountId: String(selectedAccount._id),
        emailAccountLabel: selectedAccount.name || selectedAccount.fromAddress || accountIdToUse
    };
};

const fetchRemoteAttachmentPayloads = async (cloudinaryUrls = []) => {
    const payloads = [];

    for (const item of cloudinaryUrls) {
        const url = String(item?.url || '').trim();
        if (!url) {
            throw new Error('Each cloudinaryUrls item must include a url.');
        }

        const response = await axios.get(url, { responseType: 'arraybuffer', timeout: 20000 });
        const pathSegment = url.split('/').pop()?.split('?')[0] || 'attachment';
        const filename = sanitizeFileName(item?.filename, pathSegment);

        payloads.push({
            filename,
            content: Buffer.from(response.data),
            contentType: response.headers['content-type'] || 'application/octet-stream',
            cloudinaryUrl: url,
            publicId: extractPublicIdFromUrl(url) || ''
        });
    }

    return payloads;
};

const uploadAttachmentBufferToCloudinary = async (companyId, file) => {
    const originalName = sanitizeFileName(file?.originalname, 'attachment');
    const extension = originalName.includes('.') ? `.${originalName.split('.').pop()}` : '';
    const baseName = originalName.replace(/\.[^/.]+$/, '') || 'attachment';
    const publicId = `${baseName.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'attachment'}-${Date.now()}${extension}`;

    const uploadResult = await new Promise((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream(
            {
                folder: `talentcio/${companyId}/hr-emails`,
                resource_type: 'raw',
                public_id: publicId
            },
            (error, uploaded) => (error ? reject(error) : resolve(uploaded))
        );

        stream.end(file.buffer);
    });

    return {
        filename: originalName,
        cloudinaryUrl: uploadResult?.secure_url || '',
        publicId: uploadResult?.public_id || ''
    };
};

exports.getEmployees = async (req, res) => {
    try {
        const page = Math.max(Number.parseInt(req.query?.page, 10) || 1, 1);
        const limit = Math.min(Math.max(Number.parseInt(req.query?.limit, 10) || 20, 1), 100);
        const search = String(req.query?.search || '').trim();
        const baseQuery = {
            companyId: req.companyId,
            isActive: true,
            isDeleted: { $ne: true }
        };

        if (search) {
            const regex = new RegExp(escapeRegex(search), 'i');
            baseQuery.$or = [
                { firstName: regex },
                { lastName: regex },
                { email: regex },
                { employeeCode: regex },
                { department: regex }
            ];
        }

        const [total, users] = await Promise.all([
            User.countDocuments(baseQuery),
            User.find(baseQuery)
                .select('firstName lastName email employeeCode department employeeProfile')
                .populate('employeeProfile', 'contact.workEmail contact.personalEmail employment.designation employment.department')
                .sort({ firstName: 1, lastName: 1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .lean()
        ]);

        const employees = users.map((user) => {
            const profile = user.employeeProfile || {};
            const resolvedEmail = resolveRecipientEmail(user, profile);

            return {
                _id: user._id,
                firstName: user.firstName || '',
                lastName: user.lastName || '',
                email: resolvedEmail,
                employeeCode: user.employeeCode || '',
                department: profile?.employment?.department || user.department || '',
                designation: profile?.employment?.designation || '',
                workEmail: profile?.contact?.workEmail || '',
                personalEmail: profile?.contact?.personalEmail || ''
            };
        });

        return res.json({
            employees,
            total,
            totalPages: Math.max(Math.ceil(total / limit), 1)
        });
    } catch (error) {
        console.error('getEmployees error:', error);
        return res.status(500).json({ message: 'Failed to fetch active employees.' });
    }
};

exports.getTemplates = async (req, res) => {
    try {
        const templates = await EmailTemplate.find({
            companyId: req.companyId,
            scope: 'general',
            isActive: true,
            isDeleted: { $ne: true },
            $or: [
                { templateType: 'general' },
                { templateType: { $exists: false } }
            ]
        })
            .select('_id name subject htmlBody templateType category')
            .sort({ updatedAt: -1 })
            .lean();

        return res.json({ templates });
    } catch (error) {
        console.error('getTemplates error:', error);
        return res.status(500).json({ message: 'Failed to fetch email templates.' });
    }
};

exports.getRecipientDocuments = async (req, res) => {
    try {
        const rawUserIds = req.query.userIds;
        if (!rawUserIds) {
            return res.status(400).json({ message: 'No userIds provided.' });
        }
        const userIds = String(rawUserIds)
            .split(',')
            .map((id) => id.trim())
            .filter((id) => mongoose.isValidObjectId(id));

        if (userIds.length === 0) {
            return res.json({ documentsByUser: {}, availableCategories: [] });
        }

        const profiles = await EmployeeProfile.find({
            user: { $in: userIds },
            companyId: req.companyId
        })
            .select('user documents')
            .lean();

        const documentsByUser = {};
        const categoriesSet = new Set();
        let hasRevisedOfferLetter = false;

        profiles.forEach((p) => {
            const uid = String(p.user);
            const activeDocs = (p.documents || [])
                .filter((d) => d && d.isDeleted !== true && d.url)
                .map((d) => {
                    const cat = d.category || 'Other';
                    categoriesSet.add(cat);
                    if (isRevisedLetterDoc(d)) {
                        hasRevisedOfferLetter = true;
                    }
                    return {
                        _id: String(d._id),
                        title: d.title || d.fileName || 'Document',
                        fileName: d.fileName || 'document.pdf',
                        url: d.url,
                        category: cat,
                        verificationStatus: d.verificationStatus || 'Verified',
                        uploadDate: d.uploadDate || d.createdAt
                    };
                });
            documentsByUser[uid] = activeDocs;
        });

        const availableCategories = Array.from(categoriesSet);
        if (hasRevisedOfferLetter && !availableCategories.includes('Revised Offer Letter')) {
            availableCategories.unshift('Revised Offer Letter');
        }

        return res.json({
            documentsByUser,
            availableCategories
        });
    } catch (error) {
        console.error('getRecipientDocuments error:', error);
        return res.status(500).json({ message: 'Failed to fetch recipient documents.' });
    }
};

exports.sendHREmail = async (req, res) => {
    try {
        const requestedFiles = Array.isArray(req.files) ? req.files : [];
        const recipientUserIds = parseJsonArray(req.body?.recipientUserIds, 'recipientUserIds')
            .map((value) => String(value || '').trim())
            .filter(Boolean);
        const cloudinaryUrls = parseJsonArray(req.body?.cloudinaryUrls, 'cloudinaryUrls');
        const dossierSave = String(req.body?.dossierSave || 'true').trim().toLowerCase() !== 'false';

        let customEmails = {};
        if (req.body?.customEmails) {
            try {
                customEmails = typeof req.body.customEmails === 'string'
                    ? JSON.parse(req.body.customEmails)
                    : req.body.customEmails;
            } catch (e) {
                console.error('Failed to parse customEmails:', e);
            }
        }

        let recipientDossierDocs = {};
        if (req.body?.recipientDossierDocs) {
            try {
                recipientDossierDocs = typeof req.body.recipientDossierDocs === 'string'
                    ? JSON.parse(req.body.recipientDossierDocs)
                    : req.body.recipientDossierDocs;
            } catch (e) {
                console.error('Failed to parse recipientDossierDocs:', e);
            }
        }
        const commonDossierCategory = String(req.body?.commonDossierCategory || '').trim();

        const dossierCategory = String(req.body?.dossierCategory || '').trim();
        const notes = String(req.body?.notes || '').trim();
        const cc = String(req.body?.cc || '').trim();
        const bcc = String(req.body?.bcc || '').trim();
        const totalAttachmentCount = requestedFiles.length + cloudinaryUrls.length;

        if (recipientUserIds.length === 0) {
            return res.status(400).json({ message: 'Select at least one recipient.' });
        }

        if (requestedFiles.length > MAX_ATTACHMENTS || totalAttachmentCount > MAX_ATTACHMENTS) {
            return res.status(400).json({ message: `A maximum of ${MAX_ATTACHMENTS} uploaded attachments is allowed.` });
        }

        if (totalAttachmentCount > 0 && dossierSave && !dossierCategory) {
            return res.status(400).json({ message: 'Choose a dossier category when saving attachments to the dossier.' });
        }

        if (dossierCategory && !ALLOWED_DOSSIER_CATEGORIES.has(dossierCategory)) {
            return res.status(400).json({ message: 'Invalid dossier category.' });
        }

        const company = req.company || await Company.findById(req.companyId).select('name').lean();
        const templateId = String(req.body?.emailTemplateId || '').trim();
        let selectedTemplate = null;

        if (templateId) {
            if (!mongoose.isValidObjectId(templateId)) {
                return res.status(400).json({ message: 'Invalid email template id.' });
            }

            selectedTemplate = await EmailTemplate.findOne({
                _id: templateId,
                companyId: req.companyId,
                scope: 'general',
                isActive: true,
                isDeleted: { $ne: true }
            }).lean();

            if (!selectedTemplate) {
                return res.status(400).json({ message: 'Selected email template was not found.' });
            }
        }

        const subjectTemplate = String(req.body?.subject || selectedTemplate?.subject || '').trim();
        const bodyTemplate = String(req.body?.htmlBody || selectedTemplate?.htmlBody || '');

        if (!subjectTemplate || !bodyTemplate.trim()) {
            return res.status(400).json({ message: 'Email subject and body are required.' });
        }

        const subjectValidation = validateTemplateSyntax(subjectTemplate, GENERAL_EMAIL_TEMPLATE_PLACEHOLDERS);
        if (!subjectValidation.valid) {
            return res.status(400).json({ message: `Subject error: ${subjectValidation.message}` });
        }

        const bodyValidation = validateTemplateSyntax(bodyTemplate, GENERAL_EMAIL_TEMPLATE_PLACEHOLDERS);
        if (!bodyValidation.valid) {
            return res.status(400).json({ message: `Body error: ${bodyValidation.message}` });
        }

        const remoteAttachmentPayloads = await fetchRemoteAttachmentPayloads(cloudinaryUrls);

        // Pre-upload any locally uploaded files once to Cloudinary so that all recipients and audit logs have permanent URLs
        const uploadedLocalAttachments = [];
        for (const file of requestedFiles) {
            try {
                const uploaded = await uploadAttachmentBufferToCloudinary(req.companyId, file);
                uploadedLocalAttachments.push(uploaded);
            } catch (uploadError) {
                console.error(`Failed to pre-upload attachment ${file?.originalname || ''} to Cloudinary:`, uploadError);
                uploadedLocalAttachments.push({
                    filename: sanitizeFileName(file?.originalname, 'attachment'),
                    cloudinaryUrl: '',
                    publicId: ''
                });
            }
        }

        const localAttachmentPayloads = requestedFiles.map((file) => ({
            filename: sanitizeFileName(file.originalname, 'attachment'),
            content: file.buffer,
            contentType: file.mimetype || 'application/octet-stream'
        }));
        const emailAttachments = [
            ...localAttachmentPayloads,
            ...remoteAttachmentPayloads.map((item) => ({
                filename: item.filename,
                content: item.content,
                contentType: item.contentType
            }))
        ];
        const emailAccountSnapshot = await getEmailAccountSnapshot(req.companyId, req.body?.emailAccountId);
        const batchId = new mongoose.Types.ObjectId().toString();
        const sent = [];
        const failed = [];

        // Pre-fetch all recipient profiles to strictly verify document ownership
        const recipientProfiles = await EmployeeProfile.find({
            user: { $in: recipientUserIds },
            companyId: req.companyId
        })
            .select('user documents')
            .lean();

        const profileDocsByUser = new Map();
        recipientProfiles.forEach((p) => {
            profileDocsByUser.set(String(p.user), p.documents || []);
        });

        // Cache for downloaded dossier buffers across users (URL-keyed buffer cache)
        const dossierBufferCache = new Map();
        const fetchDossierBuffer = async (url) => {
            if (dossierBufferCache.has(url)) return dossierBufferCache.get(url);
            if (url.startsWith('data:')) {
                const match = url.match(/^data:([^;]+);base64,(.+)$/);
                if (!match) throw new Error('Invalid data URI attachment');
                const payload = {
                    content: Buffer.from(match[2], 'base64'),
                    contentType: match[1] || 'application/octet-stream'
                };
                dossierBufferCache.set(url, payload);
                return payload;
            }
            const resp = await axios.get(url, { responseType: 'arraybuffer', timeout: 20000 });
            const payload = {
                content: Buffer.from(resp.data),
                contentType: resp.headers['content-type'] || 'application/octet-stream'
            };
            dossierBufferCache.set(url, payload);
            return payload;
        };

        for (const recipientUserId of recipientUserIds) {
            let resolvedEmail = '';

            try {
                if (!mongoose.isValidObjectId(recipientUserId)) {
                    failed.push({ userId: recipientUserId, email: '', reason: 'Invalid user id' });
                    continue;
                }

                const user = await User.findOne({
                    _id: recipientUserId,
                    companyId: req.companyId,
                    isActive: true,
                    isDeleted: { $ne: true }
                })
                    .select('firstName lastName email department employeeCode joiningDate employeeProfile')
                    .populate('employeeProfile', 'contact.workEmail contact.personalEmail contact.mobileNumber employment.designation employment.department employment.joiningDate employment.branch')
                    .lean();

                if (!user) {
                    failed.push({ userId: recipientUserId, email: '', reason: 'Active employee not found' });
                    continue;
                }

                const profile = user.employeeProfile || null;
                resolvedEmail = customEmails[recipientUserId] || resolveRecipientEmail(user, profile);

                if (!resolvedEmail) {
                    failed.push({ userId: recipientUserId, email: '', reason: 'No email address found' });
                    continue;
                }

                // Resolve and strictly verify dossier documents for THIS specific recipient only
                const genuineUserDocs = (profileDocsByUser.get(String(recipientUserId)) || [])
                    .filter((d) => d && d.isDeleted !== true && d.url);

                const genuineDocById = new Map();
                const genuineDocByUrl = new Map();
                genuineUserDocs.forEach((d) => {
                    if (d._id) genuineDocById.set(String(d._id), d);
                    if (d.url) genuineDocByUrl.set(String(d.url), d);
                });

                const userDossierItems = [];

                // 1. Process explicitly selected individual dossier documents for this specific recipient
                if (recipientDossierDocs && Array.isArray(recipientDossierDocs[recipientUserId])) {
                    for (const item of recipientDossierDocs[recipientUserId]) {
                        // Strict ownership check: Must exist in this user's genuine profile documents
                        const genuineDoc = (item._id && genuineDocById.get(String(item._id))) ||
                                           (item.url && genuineDocByUrl.get(String(item.url)));
                        if (genuineDoc) {
                            userDossierItems.push({
                                _id: String(genuineDoc._id),
                                title: genuineDoc.title || genuineDoc.fileName,
                                fileName: genuineDoc.fileName || item.fileName || 'document.pdf',
                                url: genuineDoc.url,
                                category: genuineDoc.category
                            });
                        } else {
                            console.warn(`[HR-EMAIL SECURITY] Skipped unauthorized document for user ${recipientUserId}:`, item);
                        }
                    }
                }

                // 2. Only if no individual documents were selected for this recipient AND commonDossierCategory was specified:
                if (commonDossierCategory && userDossierItems.length === 0) {
                    const catLower = commonDossierCategory.toLowerCase();
                    let matches = [];
                    if (catLower === 'revised offer letter') {
                        const customFileLetters = genuineUserDocs.filter((d) =>
                            String(d.category || '').toLowerCase() === 'other' && isRevisedLetterDoc(d)
                        );
                        matches = customFileLetters.length > 0
                            ? customFileLetters
                            : genuineUserDocs.filter((d) => isRevisedLetterDoc(d));
                    } else if (catLower === 'custom files') {
                        matches = genuineUserDocs.filter((d) => String(d.category || '').toLowerCase() === 'other');
                    } else {
                        matches = genuineUserDocs.filter((d) =>
                            String(d.category || '').toLowerCase() === catLower ||
                            String(d.title || '').toLowerCase().includes(catLower)
                        );
                    }

                    if (matches.length > 0) {
                        // Pick strictly the single latest document for this recipient (never multiple historical revisions)
                        const latestDoc = matches.sort((a, b) => {
                            const timeA = new Date(a.uploadDate || a.createdAt || 0).getTime();
                            const timeB = new Date(b.uploadDate || b.createdAt || 0).getTime();
                            return timeB - timeA;
                        })[0];

                        if (latestDoc) {
                            userDossierItems.push({
                                _id: String(latestDoc._id),
                                title: latestDoc.title || latestDoc.fileName,
                                fileName: latestDoc.fileName || 'document.pdf',
                                url: latestDoc.url,
                                category: latestDoc.category
                            });
                        }
                    }
                }

                const userDossierAttachments = [];
                for (const item of userDossierItems) {
                    if (item.url && (item.url.startsWith('http') || item.url.startsWith('data:'))) {
                        try {
                            const bufPayload = await fetchDossierBuffer(item.url);
                            const safeHttpUrl = item.url.startsWith('http') ? item.url : '';
                            userDossierAttachments.push({
                                filename: sanitizeFileName(item.fileName || item.title, 'document.pdf'),
                                content: bufPayload.content,
                                contentType: bufPayload.contentType,
                                cloudinaryUrl: safeHttpUrl,
                                dossierDocId: item._id || null
                            });
                        } catch (fetchErr) {
                            console.warn(`Failed to fetch dossier attachment for recipient ${recipientUserId}:`, fetchErr.message);
                        }
                    }
                }

                const finalRecipientAttachments = [
                    ...emailAttachments,
                    ...userDossierAttachments.map((d) => ({
                        filename: d.filename,
                        content: d.content,
                        contentType: d.contentType
                    }))
                ];

                const templateData = buildTemplateData({ user, profile, company });
                if (customEmails[recipientUserId]) {
                    templateData.email = customEmails[recipientUserId];
                    templateData.workEmail = customEmails[recipientUserId];
                }
                const resolvedSubject = resolveTemplate(subjectTemplate, templateData);
                const resolvedHtml = renderTemplateBody(bodyTemplate, templateData);
                const emailSent = await sendEmailForCompany({
                    companyId: req.companyId,
                    emailAccountId: emailAccountSnapshot.emailAccountId,
                    to: resolvedEmail,
                    cc: cc || undefined,
                    bcc: bcc || undefined,
                    subject: resolvedSubject,
                    html: resolvedHtml,
                    attachments: finalRecipientAttachments
                });

                if (!emailSent) {
                    failed.push({ userId: recipientUserId, email: resolvedEmail, reason: 'Failed to send email' });
                    try {
                        await HREmailLog.create({
                            companyId: req.companyId,
                            batchId,
                            source: 'hr_send_page',
                            status: 'Failed',
                            failureReason: 'Failed to send email via mail server',
                            sentBy: req.user._id,
                            recipientUserId: user._id,
                            recipientEmail: resolvedEmail,
                            cc: cc || '',
                            bcc: bcc || '',
                            subject: resolvedSubject,
                            body: resolvedHtml,
                            type: 'general',
                            templateId: selectedTemplate?._id || null,
                            templateName: selectedTemplate?.name || '',
                            emailAccountId: emailAccountSnapshot.emailAccountId,
                            emailAccountLabel: emailAccountSnapshot.emailAccountLabel,
                            attachments: [
                                ...uploadedLocalAttachments.map((item) => ({
                                    filename: item.filename,
                                    cloudinaryUrl: item.cloudinaryUrl,
                                    publicId: item.publicId,
                                    dossierDocId: null
                                })),
                                ...remoteAttachmentPayloads.map((item) => ({
                                    filename: item.filename,
                                    cloudinaryUrl: item.cloudinaryUrl,
                                    publicId: item.publicId,
                                    dossierDocId: null
                                })),
                                ...userDossierAttachments.map((item) => ({
                                    filename: item.filename,
                                    cloudinaryUrl: item.cloudinaryUrl,
                                    publicId: extractPublicIdFromUrl(item.cloudinaryUrl) || '',
                                    dossierDocId: item.dossierDocId
                                }))
                            ],
                            notes: notes || undefined,
                            sentAt: new Date()
                        });
                    } catch (failLogErr) {
                        console.error('Failed to log failed email delivery:', failLogErr);
                    }
                    continue;
                }

                let dossierSaved = false;
                let dossierSaveError = '';
                const baseAttachments = [
                    ...uploadedLocalAttachments.map((item) => ({
                        filename: item.filename,
                        cloudinaryUrl: item.cloudinaryUrl,
                        publicId: item.publicId,
                        dossierDocId: null
                    })),
                    ...remoteAttachmentPayloads.map((item) => ({
                        filename: item.filename,
                        cloudinaryUrl: item.cloudinaryUrl,
                        publicId: item.publicId,
                        dossierDocId: null
                    }))
                ];
                let loggedAttachments = [
                    ...baseAttachments,
                    ...userDossierAttachments.map((item) => ({
                        filename: item.filename,
                        cloudinaryUrl: item.cloudinaryUrl,
                        publicId: extractPublicIdFromUrl(item.cloudinaryUrl) || '',
                        dossierDocId: item.dossierDocId
                    }))
                ];
                let dossierDocIds = [];

                if (dossierSave && totalAttachmentCount > 0) {
                    if (!profile?._id) {
                        dossierSaveError = 'Profile not found';
                    } else {
                        try {
                            const profileDoc = await EmployeeProfile.findOne({
                                _id: profile._id,
                                companyId: req.companyId
                            });

                            if (!profileDoc) {
                                dossierSaveError = 'Profile not found';
                            } else {
                                const combinedAttachments = [
                                    ...uploadedLocalAttachments,
                                    ...remoteAttachmentPayloads.map((item) => ({
                                        filename: item.filename,
                                        cloudinaryUrl: item.cloudinaryUrl,
                                        publicId: item.publicId
                                    }))
                                ];

                                profileDoc.documents = Array.isArray(profileDoc.documents) ? profileDoc.documents : [];
                                loggedAttachments = [];

                                combinedAttachments.forEach((attachment) => {
                                    profileDoc.documents.push({
                                        category: resolveProfileStorageCategory(dossierCategory || 'Other'),
                                        title: attachment.filename,
                                        fileName: attachment.filename,
                                        url: attachment.cloudinaryUrl,
                                        uploadDate: new Date(),
                                        verificationStatus: 'Pending Review',
                                        uploadedBy: req.user._id,
                                        notes: notes || undefined
                                    });

                                    const savedDoc = profileDoc.documents[profileDoc.documents.length - 1];
                                    const savedDocId = savedDoc?._id || null;
                                    dossierDocIds.push(savedDocId);
                                    loggedAttachments.push({
                                        filename: attachment.filename,
                                        cloudinaryUrl: attachment.cloudinaryUrl,
                                        publicId: attachment.publicId,
                                        dossierDocId: savedDocId
                                    });
                                });

                                // Append any dossier attachments to loggedAttachments
                                userDossierAttachments.forEach((item) => {
                                    loggedAttachments.push({
                                        filename: item.filename,
                                        cloudinaryUrl: item.cloudinaryUrl,
                                        publicId: extractPublicIdFromUrl(item.cloudinaryUrl) || '',
                                        dossierDocId: item.dossierDocId
                                    });
                                });

                                await profileDoc.save();
                                await syncDocumentSubmissionStatus(profileDoc);
                                dossierSaved = true;
                            }
                        } catch (saveError) {
                            console.error('Failed to save to dossier:', saveError);
                            dossierSaveError = saveError.message || 'Failed to save attachments to dossier';
                        }
                    }
                }

                await HREmailLog.create({
                    companyId: req.companyId,
                    batchId,
                    source: 'hr_send_page',
                    status: 'Sent',
                    sentBy: req.user._id,
                    recipientUserId: user._id,
                    recipientEmail: resolvedEmail,
                    cc: cc || '',
                    bcc: bcc || '',
                    subject: resolvedSubject,
                    body: resolvedHtml,
                    type: req.body?.type && ['onboarding', 'general', 'offboarding', 'adhoc', 'template'].includes(req.body.type)
                        ? req.body.type
                        : (['onboarding', 'offboarding'].includes(selectedTemplate?.templateType)
                            ? selectedTemplate.templateType
                            : 'general'),
                    templateId: selectedTemplate?._id || null,
                    templateName: selectedTemplate?.name || '',
                    emailAccountId: emailAccountSnapshot.emailAccountId,
                    emailAccountLabel: emailAccountSnapshot.emailAccountLabel,
                    attachments: loggedAttachments,
                    dossierCategory: dossierCategory || 'Other',
                    dossierSaved,
                    dossierSaveError: dossierSaveError || undefined,
                    dossierDocIds,
                    notes: notes || undefined,
                    sentAt: new Date()
                });

                sent.push({
                    userId: recipientUserId,
                    email: resolvedEmail,
                    name: `${user.firstName || ''} ${user.lastName || ''}`.trim() || resolvedEmail,
                    dossierSaved,
                    dossierSaveError,
                    dossierDocIds: dossierDocIds || [],
                    dossierAttachmentsCount: userDossierAttachments.length
                });
            } catch (recipientError) {
                console.error(`Failed to process recipient ${recipientUserId}:`, recipientError);
                failed.push({
                    userId: recipientUserId,
                    email: resolvedEmail,
                    reason: recipientError.message || 'Failed to process recipient'
                });
            }
        }

        return res.json({
            message: `Sent to ${sent.length} recipient${sent.length === 1 ? '' : 's'}${failed.length > 0 ? `, ${failed.length} failed` : ''}.`,
            totalSent: sent.length,
            totalFailed: failed.length,
            sentCount: sent.length,
            failedCount: failed.length,
            sent,
            failed
        });
    } catch (error) {
        console.error('sendHREmail error:', error);
        return res.status(500).json({ message: error.message || 'Failed to send HR email.' });
    }
};

exports.getHistory = async (req, res) => {
    try {
        const { type = 'general' } = req.query;
        const user = await User.findById(req.params.userId).select('email').lean();
        const emailList = [];
        if (user && user.email) {
            emailList.push(user.email.toLowerCase());
        }
        const profile = await EmployeeProfile.findOne({ user: req.params.userId })
            .select('contact.workEmail contact.personalEmail')
            .lean();
        if (profile && profile.contact) {
            if (profile.contact.workEmail) emailList.push(profile.contact.workEmail.toLowerCase());
            if (profile.contact.personalEmail) emailList.push(profile.contact.personalEmail.toLowerCase());
        }

        const query = {
            companyId: req.companyId,
            type: type === 'general' ? { $in: ['general', 'adhoc', 'template'] } : type
        };

        if (emailList.length > 0) {
            query.$or = [
                { recipientUserId: req.params.userId },
                { recipientEmail: { $in: emailList } }
            ];
        } else {
            query.recipientUserId = req.params.userId;
        }

        const history = await HREmailLog.find(query)
            .populate('sentBy', 'firstName lastName')
            .populate('templateId', 'name')
            .sort({ sentAt: -1 })
            .limit(20)
            .lean();

        return res.json({ history });
    } catch (error) {
        console.error('getHistory error:', error);
        return res.status(500).json({ message: 'Failed to fetch HR email history.' });
    }
};

exports.getEmailHistory = async (req, res) => {
    try {
        const page = Math.max(Number.parseInt(req.query?.page, 10) || 1, 1);
        const limit = Math.min(Math.max(Number.parseInt(req.query?.limit, 10) || 20, 1), 100);
        const search = String(req.query?.search || '').trim();
        const type = String(req.query?.type || '').trim();
        const recipientUserId = String(req.query?.recipientUserId || '').trim();
        const sentBy = String(req.query?.sentBy || '').trim();
        const hasAttachments = String(req.query?.hasAttachments || '').trim();
        const startDate = req.query?.startDate;
        const endDate = req.query?.endDate;

        const query = {
            companyId: req.companyId
        };

        if (type && type !== 'all') {
            query.type = type;
        }

        if (recipientUserId && mongoose.isValidObjectId(recipientUserId)) {
            query.recipientUserId = recipientUserId;
        }

        if (sentBy && mongoose.isValidObjectId(sentBy)) {
            query.sentBy = sentBy;
        }

        if (hasAttachments === 'true') {
            query['attachments.0'] = { $exists: true };
        } else if (hasAttachments === 'false') {
            query['attachments.0'] = { $exists: false };
        }

        if (startDate || endDate) {
            query.sentAt = {};
            if (startDate) {
                const start = new Date(startDate);
                if (!isNaN(start.getTime())) {
                    start.setHours(0, 0, 0, 0);
                    query.sentAt.$gte = start;
                }
            }
            if (endDate) {
                const end = new Date(endDate);
                if (!isNaN(end.getTime())) {
                    end.setHours(23, 59, 59, 999);
                    query.sentAt.$lte = end;
                }
            }
            if (Object.keys(query.sentAt).length === 0) {
                delete query.sentAt;
            }
        }

        if (search) {
            const regex = new RegExp(escapeRegex(search), 'i');

            const matchingUsers = await User.find({
                companyId: req.companyId,
                $or: [
                    { firstName: regex },
                    { lastName: regex },
                    { email: regex },
                    { employeeCode: regex }
                ]
            }).select('_id').lean();
            const matchingUserIds = matchingUsers.map((u) => u._id);

            query.$or = [
                { subject: regex },
                { recipientEmail: regex },
                { notes: regex },
                { templateName: regex },
                { recipientUserId: { $in: matchingUserIds } },
                { sentBy: { $in: matchingUserIds } }
            ];
        }

        const [total, logs] = await Promise.all([
            HREmailLog.countDocuments(query),
            HREmailLog.find(query)
                .populate('sentBy', 'firstName lastName email profilePicture')
                .populate({
                    path: 'recipientUserId',
                    select: 'firstName lastName email employeeCode department employeeProfile',
                    populate: {
                        path: 'employeeProfile',
                        select: 'contact.workEmail contact.personalEmail employment.designation employment.department'
                    }
                })
                .populate('templateId', 'name subject')
                .sort({ sentAt: -1 })
                .skip((page - 1) * limit)
                .limit(limit)
                .lean()
        ]);

        const formattedLogs = logs.map((log) => {
            const recipient = log.recipientUserId || {};
            const profile = recipient.employeeProfile || {};
            const recipientName = recipient.firstName
                ? `${recipient.firstName} ${recipient.lastName || ''}`.trim()
                : (log.recipientEmail ? log.recipientEmail.split('@')[0] : 'Employee');
            const senderName = log.sentBy
                ? `${log.sentBy.firstName || ''} ${log.sentBy.lastName || ''}`.trim()
                : 'System / HR';

            return {
                ...log,
                recipientName,
                recipientEmployeeCode: recipient.employeeCode || '',
                recipientDepartment: profile?.employment?.department || recipient.department || '',
                recipientDesignation: profile?.employment?.designation || '',
                senderName,
                senderEmail: log.sentBy?.email || '',
                senderProfilePicture: log.sentBy?.profilePicture || '',
                attachmentsCount: Array.isArray(log.attachments) ? log.attachments.length : 0,
                status: log.status || 'Sent'
            };
        });

        const [totalSentCount, totalWithAttachments] = await Promise.all([
            HREmailLog.countDocuments({ companyId: req.companyId }),
            HREmailLog.countDocuments({ companyId: req.companyId, 'attachments.0': { $exists: true } })
        ]);

        return res.json({
            logs: formattedLogs,
            total,
            page,
            limit,
            totalPages: Math.max(Math.ceil(total / limit), 1),
            summary: {
                totalCount: totalSentCount,
                totalWithAttachments
            }
        });
    } catch (error) {
        console.error('getEmailHistory error:', error);
        return res.status(500).json({ message: 'Failed to fetch HR email history.' });
    }
};

exports.getEmailLogDetail = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.isValidObjectId(id)) {
            return res.status(400).json({ message: 'Invalid log ID.' });
        }

        const log = await HREmailLog.findOne({
            _id: id,
            companyId: req.companyId
        })
            .populate('sentBy', 'firstName lastName email profilePicture')
            .populate({
                path: 'recipientUserId',
                select: 'firstName lastName email employeeCode department employeeProfile',
                populate: {
                    path: 'employeeProfile',
                    select: 'contact.workEmail contact.personalEmail employment.designation employment.department'
                }
            })
            .populate('templateId', 'name subject htmlBody')
            .lean();

        if (!log) {
            return res.status(404).json({ message: 'Email log not found.' });
        }

        const recipient = log.recipientUserId || {};
        const profile = recipient.employeeProfile || {};
        const recipientName = recipient.firstName
            ? `${recipient.firstName} ${recipient.lastName || ''}`.trim()
            : (log.recipientEmail ? log.recipientEmail.split('@')[0] : 'Employee');
        const senderName = log.sentBy
            ? `${log.sentBy.firstName || ''} ${log.sentBy.lastName || ''}`.trim()
            : 'System / HR';

        return res.json({
            log: {
                ...log,
                recipientName,
                recipientEmployeeCode: recipient.employeeCode || '',
                recipientDepartment: profile?.employment?.department || recipient.department || '',
                recipientDesignation: profile?.employment?.designation || '',
                senderName,
                senderEmail: log.sentBy?.email || '',
                senderProfilePicture: log.sentBy?.profilePicture || '',
                attachmentsCount: Array.isArray(log.attachments) ? log.attachments.length : 0,
                status: log.status || 'Sent'
            }
        });
    } catch (error) {
        console.error('getEmailLogDetail error:', error);
        return res.status(500).json({ message: 'Failed to fetch email detail.' });
    }
};
