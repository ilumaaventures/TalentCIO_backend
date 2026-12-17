const mongoose = require('mongoose');
const { HiringRequest } = require('../../model/hiringRequest.model');
const ClientModel = require('../../../client/client.model');
const {
    buildAccessibleHiringRequestQuery,
    hasGlobalRequisitionPermission,
    isHiringRequestAdmin
} = require('../../utils/hiringRequestAccess');

const escapeRegex = (string) => (string || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

exports.getTAClients = async (req, res) => {
    try {
        const companyId = req.companyId;
        const isGlobalViewer = isHiringRequestAdmin(req.user) || hasGlobalRequisitionPermission(req.user, 'view');

        // Fetch all registered clients for companyId from ClientModel (Active & Inactive)
        const registeredClients = await ClientModel.find({
            companyId: companyId
        }).select('_id name companyName status taStatus').lean();

        const registeredClientMetaMap = new Map();
        const clientStatsMap = new Map();

        registeredClients.forEach(client => {
            const name = (client.name || client.companyName || '').trim();
            if (name) {
                const key = name.toLowerCase();
                const effectiveTAStatus = (client.status === 'Inactive' || client.taStatus === 'Inactive') ? 'Inactive' : 'Active';
                const meta = {
                    id: String(client._id),
                    name,
                    status: effectiveTAStatus
                };
                registeredClientMetaMap.set(key, meta);
                if (isGlobalViewer) {
                    clientStatsMap.set(key, {
                        ...meta,
                        activePositions: 0,
                        pendingPositions: 0,
                        closedPositions: 0,
                        rejectedPositions: 0,
                        totalPositions: 0
                    });
                }
            }
        });

        const accessibleQuery = await buildAccessibleHiringRequestQuery(companyId, req.user, { action: 'view' });
        const accessibleRequests = await HiringRequest.find({
            ...accessibleQuery,
            isDeleted: { $ne: true }
        }).select('companyId client status sharedTenants').lean();

        const pendingStatuses = new Set(['Pending', 'Pending Approval', 'Pending_Approval', 'Pending_L1', 'Pending_Final', 'Submitted']);

        accessibleRequests.forEach((hr) => {
            const isOwnerCompany = String(hr.companyId) === String(companyId);
            let effectiveClient = hr.client;
            if (!isOwnerCompany && Array.isArray(hr.sharedTenants)) {
                const myShare = hr.sharedTenants.find(
                    (st) => String(st.companyId) === String(companyId) && !['Pending', 'Rejected'].includes(st.status)
                );
                if (myShare?.assignedClient && String(myShare.assignedClient).trim()) {
                    effectiveClient = myShare.assignedClient;
                }
            }

            const name = typeof effectiveClient === 'string' ? effectiveClient.trim() : '';
            if (!name) return;

            const key = name.toLowerCase();
            if (!clientStatsMap.has(key)) {
                const meta = registeredClientMetaMap.get(key);
                clientStatsMap.set(key, {
                    id: meta?.id || name,
                    name: meta?.name || name,
                    status: meta?.status || 'Active',
                    activePositions: 0,
                    pendingPositions: 0,
                    closedPositions: 0,
                    rejectedPositions: 0,
                    totalPositions: 0
                });
            }

            const entry = clientStatsMap.get(key);
            if (hr.status === 'Approved') {
                entry.activePositions += 1;
            } else if (pendingStatuses.has(hr.status)) {
                entry.pendingPositions += 1;
            } else if (hr.status === 'Closed') {
                entry.closedPositions += 1;
            } else if (hr.status === 'Rejected') {
                entry.rejectedPositions += 1;
            }
            entry.totalPositions += 1;
        });

        const result = Array.from(clientStatsMap.values()).sort((a, b) => a.name.localeCompare(b.name));

        res.json(result);
    } catch (error) {
        console.error('Error fetching TA clients:', error);
        res.status(500).json({ message: 'Failed to fetch clients', error: error.message });
    }
};

exports.updateClientStatus = async (req, res) => {
    try {
        const { clientName, clientId, status } = req.body;
        const companyId = req.companyId;

        if (!status || !['Active', 'Inactive'].includes(status)) {
            return res.status(400).json({ message: 'Invalid status value. Must be Active or Inactive.' });
        }

        let targetName = clientName ? clientName.trim() : '';
        let clientDoc = null;

        if (clientId && mongoose.Types.ObjectId.isValid(clientId)) {
            clientDoc = await ClientModel.findOne({ _id: clientId, companyId });
        }

        if (!clientDoc && targetName) {
            clientDoc = await ClientModel.findOne({
                companyId,
                name: { $regex: new RegExp('^' + escapeRegex(targetName) + '$', 'i') }
            });
        }

        if (clientDoc) {
            clientDoc.taStatus = status;
            await clientDoc.save();
            targetName = clientDoc.name || targetName;
        } else if (targetName) {
            clientDoc = await ClientModel.create({
                name: targetName,
                companyId,
                status: 'Active',
                taStatus: status
            });
        } else {
            return res.status(400).json({ message: 'Client name or ID is required.' });
        }

        // When client is set to Inactive, move all associated requisitions to Closed and unpublish from job boards
        if (status === 'Inactive' && targetName) {
            const escapedName = escapeRegex(targetName);
            const matchingReqs = await HiringRequest.find({
                companyId,
                client: { $regex: new RegExp('^' + escapedName + '$', 'i') }
            }).select('_id hiringDetails').lean();

            for (const reqDoc of matchingReqs) {
                const hiringDetails = reqDoc.hiringDetails || {};
                const openPos = Math.max(Number(hiringDetails.openPositions) || 0, 0);
                const closedPos = Math.max(Number(hiringDetails.closedPositions) || 0, 0);
                const origPos = Math.max(Number(hiringDetails.originalOpenPositions) || 0, openPos + closedPos, 1);

                await HiringRequest.findByIdAndUpdate(
                    reqDoc._id,
                    {
                        $set: {
                            status: 'Closed',
                            closedAt: new Date(),
                            isPublic: false,
                            isJobVisible: false,
                            isResourceGatewayPublic: false,
                            'hiringDetails.openPositions': 0,
                            'hiringDetails.closedPositions': origPos,
                            'hiringDetails.originalOpenPositions': origPos
                        }
                    }
                );
            }
        }

        return res.json({
            message: `Client status updated to ${status} successfully.`,
            client: clientDoc
        });
    } catch (error) {
        console.error('Error updating client status:', error);
        return res.status(500).json({ message: 'Failed to update client status', error: error.message });
    }
};

