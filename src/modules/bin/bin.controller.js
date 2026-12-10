const {
    getEntityModel,
    getDeletedEntityKeys,
    restoreProjectTree,
    restoreModuleTree,
    restoreTaskTree,
    getEntityConflictLabel,
    findRestoreConflict,
    moveEntityToBin,
    purgeDeletedDocument
} = require('../bin/bin.service');
const Company = require('../company/company.model');
const User = require('../user/user.model');

const ENTITY_POPULATE_FIELDS = 'firstName lastName email';

const binSummaryCache = new Map();
const BIN_SUMMARY_CACHE_TTL_MS = 60000; // 60 seconds (invalidated immediately on mutations)
const BIN_QUERY_BATCH_SIZE = 6;

const invalidateBinCache = (companyId) => {
    if (companyId) {
        const key = String(companyId);
        binSummaryCache.delete(key);
        binSummaryCache.delete(`summary:${key}`);
    } else {
        binSummaryCache.clear();
    }
};

const mapWithConcurrency = async (items, limit, worker) => {
    const results = new Array(items.length);
    for (let i = 0; i < items.length; i += limit) {
        const batch = items.slice(i, i + limit);
        const batchResults = await Promise.all(batch.map((item, offset) => worker(item, i + offset)));
        for (let j = 0; j < batchResults.length; j += 1) {
            results[i + j] = batchResults[j];
        }
    }
    return results;
};

const enforceUserRestorePlanLimit = async (companyId, action, hasConflictingItem) => {
    if (String(action || '').trim().toLowerCase() === 'replace' && hasConflictingItem) {
        return null;
    }

    const company = await Company.findById(companyId).populate('planId');
    if (!company?.planId?.maxUsers) {
        return null;
    }

    const activeUserCount = await User.countDocuments({ companyId, isActive: true });
    if (activeUserCount >= company.planId.maxUsers) {
        return {
            status: 403,
            body: {
                message: `Cannot restore user. Your company already has ${activeUserCount} active users, 
                which meets the current plan limit of ${company.planId.maxUsers}. 
                Move an active user to the recycle bin, deactivate one, 
                or upgrade the plan before restoring this user.`
            }
        };
    }

    return null;
};

const restoreEntityTree = async (entity, item, req) => {
    const entityKey = String(entity || '').toLowerCase();

    if (entityKey === 'project') {
        await restoreProjectTree(item._id, req.companyId);
    }

    if (entityKey === 'module') {
        await restoreModuleTree(item._id, req.companyId);
    }

    if (entityKey === 'task') {
        await restoreTaskTree(item._id, req.companyId);
    }

    if (entityKey === 'user') {
        item.isActive = true;
        await item.save();
    }

    if (entityKey === 'emailtemplate') {
        item.isActive = true;
        await item.save();
    }

    if (entityKey === 'onboardingtemplate') {
        const company = await Company.findById(req.companyId);
        const exists = company?.settings?.onboarding?.dynamicTemplates?.some(t => t._id.toString() === item.originalId);
        if (exists) {
            await Company.updateOne(
                { _id: req.companyId, 'settings.onboarding.dynamicTemplates._id': item.originalId },
                { $set: { 'settings.onboarding.dynamicTemplates.$.isDeleted': false } }
            );
        } else {
            await Company.findByIdAndUpdate(req.companyId, {
                $push: {
                    'settings.onboarding.dynamicTemplates': {
                        _id: item.originalId,
                        name: item.name,
                        url: item.url,
                        publicId: item.publicId,
                        isRequired: item.isRequired,
                        isDeleted: false
                    }
                }
            });
        }
        await item.deleteOne();
    }

    if (entityKey === 'onboardingpolicy') {
        const company = await Company.findById(req.companyId);
        const exists = company?.settings?.onboarding?.policies?.some(p => p._id.toString() === item.originalId);
        if (exists) {
            await Company.updateOne(
                { _id: req.companyId, 'settings.onboarding.policies._id': item.originalId },
                { $set: { 'settings.onboarding.policies.$.isDeleted': false } }
            );
        } else {
            await Company.findByIdAndUpdate(req.companyId, {
                $push: {
                    'settings.onboarding.policies': {
                        _id: item.originalId,
                        name: item.name,
                        url: item.url,
                        publicId: item.publicId,
                        isRequired: item.isRequired,
                        isDeleted: false
                    }
                }
            });
        }
        await item.deleteOne();
    }

    if (entityKey === 'crmimportdata' || entityKey === 'importdata') {
        const CrmLead = require('../crm/models/crmLead.model');
        if (item.isConvertedToLead && item.leadId) {
            await CrmLead.updateOne(
                { _id: item.leadId, companyId: req.companyId },
                { $set: { isDeleted: false, deletedAt: null, deletedBy: null } }
            );
        }
    }

    if (entityKey === 'crmlead' || entityKey === 'lead') {
        const CrmImportData = require('../crm/models/crmImportData.model');
        const compName = (item.companyName || '').trim();
        const orConditions = [{ leadId: item._id }];
        if (compName) {
            orConditions.push({ companyName: new RegExp(`^${compName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') });
        }
        await CrmImportData.updateMany(
            { companyId: req.companyId, $or: orConditions },
            { $set: { isConvertedToLead: true, leadId: item._id } }
        );
    }
};

const buildConflictResponse = (entity, binItem, activeItem) => {
    const entityLabel = String(entity || 'item').toLowerCase();
    const conflictingLabel = getEntityConflictLabel(entity, activeItem);
    const restoringLabel = getEntityConflictLabel(entity, binItem);

    return {
        message: `A matching ${entityLabel} already exists. Choose replace to move "${conflictingLabel}" to the bin and restore "${restoringLabel}", or cancel.`,
        requiresAction: true,
        options: ['replace', 'cancel'],
        conflict: {
            id: activeItem._id,
            entity: entityLabel,
            title: conflictingLabel
        }
    };
};

exports.getBinItems = async (req, res) => {
    try {
        const { entity, page = 1, limit = 20 } = req.query;
        const companyId = req.companyId;
        const normalizedPage = Math.max(Number(page) || 1, 1);
        const normalizedLimit = Math.max(Number(limit) || 20, 1);
        const skip = (normalizedPage - 1) * normalizedLimit;

        if (entity) {
            const Model = getEntityModel(entity);
            if (!Model) {
                return res.status(400).json({ message: `Unknown entity type: ${entity}` });
            }

            const [items, total] = await Promise.all([
                Model.find({ companyId, isDeleted: true }, null, { includeDeleted: true })
                    .sort({ deletedAt: -1 })
                    .skip(skip)
                    .limit(normalizedLimit)
                    .populate('deletedBy', ENTITY_POPULATE_FIELDS)
                    .lean(),
                Model.countDocuments({ companyId, isDeleted: true })
            ]);

            return res.json({
                entity: String(entity).toLowerCase(),
                items,
                total,
                page: normalizedPage,
                limit: normalizedLimit
            });
        }

        const companyKey = String(companyId);
        const summaryOnly = req.query.summaryOnly === 'true';
        const fullCached = binSummaryCache.get(companyKey);
        if (fullCached && (Date.now() - fullCached.cachedAt) < BIN_SUMMARY_CACHE_TTL_MS) {
            if (summaryOnly) {
                return res.json({ counts: fullCached.data.counts, total: fullCached.data.total });
            }
            return res.json(fullCached.data);
        }

        if (summaryOnly) {
            const summaryKey = `summary:${companyKey}`;
            const summaryCached = binSummaryCache.get(summaryKey);
            if (summaryCached && (Date.now() - summaryCached.cachedAt) < BIN_SUMMARY_CACHE_TTL_MS) {
                return res.json(summaryCached.data);
            }

            const keys = getDeletedEntityKeys();
            const countEntries = await mapWithConcurrency(keys, BIN_QUERY_BATCH_SIZE, async (key) => {
                const Model = getEntityModel(key);
                if (!Model) return [key, 0];
                const count = await Model.countDocuments({ companyId, isDeleted: true });
                return [key, count];
            });

            const counts = Object.fromEntries(countEntries);
            const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
            const summaryData = { counts, total };
            binSummaryCache.set(summaryKey, { data: summaryData, cachedAt: Date.now() });
            return res.json(summaryData);
        }

        const keys = getDeletedEntityKeys();
        const groupedEntries = await mapWithConcurrency(keys, BIN_QUERY_BATCH_SIZE, async (key) => {
            const Model = getEntityModel(key);
            if (!Model) return [key, { items: [], total: 0 }];

            const items = await Model.find({ companyId, isDeleted: true }, null, { includeDeleted: true })
                .sort({ deletedAt: -1 })
                .limit(5)
                .populate('deletedBy', ENTITY_POPULATE_FIELDS)
                .lean();

            let total = items.length;
            // Only query countDocuments if items hit the limit of 5; otherwise total IS items.length!
            if (items.length >= 5) {
                total = await Model.countDocuments({ companyId, isDeleted: true });
            }

            return [key, { items, total }];
        });

        const groups = Object.fromEntries(groupedEntries.map(([key, value]) => [key, value.items]));
        const counts = Object.fromEntries(groupedEntries.map(([key, value]) => [key, value.total]));
        const total = Object.values(counts).reduce((sum, count) => sum + count, 0);

        const responseData = { groups, counts, total };
        binSummaryCache.set(companyKey, { data: responseData, cachedAt: Date.now() });
        binSummaryCache.set(`summary:${companyKey}`, { data: { counts, total }, cachedAt: Date.now() });

        res.json(responseData);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

exports.restoreItem = async (req, res) => {
    try {
        const { entity, id } = req.params;
        const action = String(req.body?.action || '').trim().toLowerCase();
        const entityKey = String(entity || '').toLowerCase();
        const Model = getEntityModel(entity);
        if (!Model) {
            return res.status(400).json({ message: `Unknown entity type: ${entity}` });
        }

        const item = await Model.findOne(
            { _id: id, companyId: req.companyId, isDeleted: true },
            null,
            { includeDeleted: true }
        );
        if (!item) {
            return res.status(404).json({ message: 'Item not found in bin' });
        }

        const conflictingItem = await findRestoreConflict(entity, item);
        if (conflictingItem) {
            if (action === 'cancel') {
                return res.json({ message: 'Restore cancelled', cancelled: true });
            }

            if (action !== 'replace') {
                return res.status(409).json(buildConflictResponse(entity, item, conflictingItem));
            }

            await moveEntityToBin(entity, conflictingItem, req.user?._id, req.companyId);
        }

        if (entityKey === 'user') {
            const planLimitBlock = await enforceUserRestorePlanLimit(
                req.companyId,
                action,
                Boolean(conflictingItem)
            );
            if (planLimitBlock) {
                return res.status(planLimitBlock.status).json(planLimitBlock.body);
            }
        }

        await item.restore();
        await restoreEntityTree(entity, item, req);
        invalidateBinCache(req.companyId);

        res.json({
            message: conflictingItem
                ? `${entity} restored successfully and the existing conflicting item was moved to the bin`
                : `${entity} restored successfully`
        });
    } catch (error) {
        if (error?.code === 11000) {
            return res.status(409).json({
                message: 'A conflicting active record already exists, so this item cannot be restored as-is.',
                requiresAction: true,
                options: ['replace', 'cancel']
            });
        }

        res.status(500).json({ message: error.message });
    }
};

exports.permanentDeleteItem = async (req, res) => {
    try {
        const { entity, id } = req.params;
        const Model = getEntityModel(entity);
        if (!Model) {
            return res.status(400).json({ message: `Unknown entity type: ${entity}` });
        }

        const item = await Model.findOne(
            { _id: id, companyId: req.companyId, isDeleted: true },
            null,
            { includeDeleted: true }
        );
        if (!item) {
            return res.status(404).json({ message: 'Item not found in bin' });
        }

        await purgeDeletedDocument(entity, item);
        invalidateBinCache(req.companyId);
        res.json({ message: `${entity} permanently deleted` });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};

exports.emptyBin = async (req, res) => {
    try {
        const { entity } = req.query;
        const companyId = req.companyId;

        if (entity) {
            const Model = getEntityModel(entity);
            if (!Model) {
                return res.status(400).json({ message: `Unknown entity type: ${entity}` });
            }

            const items = await Model.find({ companyId, isDeleted: true }, null, { includeDeleted: true });
            for (const item of items) {
                await purgeDeletedDocument(entity, item);
            }

            invalidateBinCache(companyId);
            return res.json({ message: `Bin for ${entity} emptied` });
        }

        for (const entityKey of getDeletedEntityKeys()) {
            const Model = getEntityModel(entityKey);
            const items = await Model.find({ companyId, isDeleted: true }, null, { includeDeleted: true });
            for (const item of items) {
                await purgeDeletedDocument(entityKey, item);
            }
        }

        invalidateBinCache(companyId);
        res.json({ message: 'Entire bin emptied' });
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
};
