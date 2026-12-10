const mongoose = require('mongoose');
const User = require('../../../user/user.model');

const USER_SELECT_FIELDS = 'firstName lastName email employeeCode profilePicture roles department departmentRef designationRef isActive isPulledByCalledBy createdAt';

const fetchActiveUsersByFilter = async (companyId, extraFilter = {}) => (
    User.find({
        companyId,
        isActive: { $ne: false },
        isDeleted: { $ne: true },
        ...extraFilter
    })
        .select(USER_SELECT_FIELDS)
        .populate('roles', 'name')
        .populate('departmentRef', 'name')
        .populate('designationRef', 'title')
        .sort({ firstName: 1, lastName: 1 })
        .lean()
);

// @desc    Get all designated Pulled By / Called By users
// @route   GET /api/ta/pulled-called-by
// @access  Private (TA view permissions)
exports.getPulledCalledByUsers = async (req, res) => {
    try {
        const users = await fetchActiveUsersByFilter(req.companyId, { isPulledByCalledBy: true });
        res.status(200).json(users);
    } catch (error) {
        console.error('Error fetching pulled/called by users:', error);
        res.status(500).json({ message: 'Server error fetching pulled/called by users', error: error.message });
    }
};

// @desc    Get all active company users available to add to Pulled By / Called By
// @route   GET /api/ta/pulled-called-by/available-users
// @access  Private (TA recruiter / config edit permissions)
exports.getAvailableUsers = async (req, res) => {
    try {
        const users = await fetchActiveUsersByFilter(req.companyId);
        res.status(200).json(users);
    } catch (error) {
        console.error('Error fetching available users for pulled/called by:', error);
        res.status(500).json({ message: 'Server error fetching available users', error: error.message });
    }
};

// @desc    Add one or multiple users to Pulled By / Called By list
// @route   POST /api/ta/pulled-called-by
// @access  Private (TA recruiter / config edit permissions)
exports.addPulledCalledByUsers = async (req, res) => {
    try {
        let userIds = req.body.userIds;
        if (!userIds && req.body.userId) {
            userIds = [req.body.userId];
        }

        if (!Array.isArray(userIds) || userIds.length === 0) {
            return res.status(400).json({ message: 'Please provide at least one valid user ID' });
        }

        const validUserIds = userIds
            .filter((id) => mongoose.Types.ObjectId.isValid(id))
            .map((id) => new mongoose.Types.ObjectId(id));

        if (validUserIds.length === 0) {
            return res.status(400).json({ message: 'No valid user IDs provided' });
        }

        await User.updateMany(
            { _id: { $in: validUserIds }, companyId: req.companyId },
            { $set: { isPulledByCalledBy: true } }
        );

        const updatedUsers = await fetchActiveUsersByFilter(req.companyId, { isPulledByCalledBy: true });

        res.status(200).json({
            success: true,
            message: `${validUserIds.length} user(s) added successfully`,
            data: updatedUsers
        });
    } catch (error) {
        console.error('Error adding pulled/called by users:', error);
        res.status(500).json({ message: 'Server error adding pulled/called by users', error: error.message });
    }
};

// @desc    Sync / set full list of Pulled By / Called By users
// @route   PUT /api/ta/pulled-called-by
// @access  Private (TA recruiter / config edit permissions)
exports.syncPulledCalledByUsers = async (req, res) => {
    try {
        const userIds = Array.isArray(req.body.userIds) ? req.body.userIds : [];
        const validUserIds = userIds
            .filter((id) => mongoose.Types.ObjectId.isValid(id))
            .map((id) => new mongoose.Types.ObjectId(id));

        if (validUserIds.length > 0) {
            await User.updateMany(
                { _id: { $in: validUserIds }, companyId: req.companyId },
                { $set: { isPulledByCalledBy: true } }
            );
        }

        await User.updateMany(
            { _id: { $nin: validUserIds }, companyId: req.companyId, isPulledByCalledBy: true },
            { $set: { isPulledByCalledBy: false } }
        );

        const updatedUsers = await fetchActiveUsersByFilter(req.companyId, { isPulledByCalledBy: true });

        res.status(200).json({
            success: true,
            message: 'Pulled By / Called By users updated successfully',
            data: updatedUsers
        });
    } catch (error) {
        console.error('Error syncing pulled/called by users:', error);
        res.status(500).json({ message: 'Server error syncing pulled/called by users', error: error.message });
    }
};

// @desc    Remove a user from Pulled By / Called By list
// @route   DELETE /api/ta/pulled-called-by/:userId
// @access  Private (TA recruiter / config edit permissions)
exports.removePulledCalledByUser = async (req, res) => {
    try {
        const { userId } = req.params;
        if (!mongoose.Types.ObjectId.isValid(userId)) {
            return res.status(400).json({ message: 'Invalid user ID' });
        }

        await User.updateOne(
            { _id: userId, companyId: req.companyId },
            { $set: { isPulledByCalledBy: false } }
        );

        res.status(200).json({
            success: true,
            message: 'User removed from Pulled By / Called By list successfully'
        });
    } catch (error) {
        console.error('Error removing pulled/called by user:', error);
        res.status(500).json({ message: 'Server error removing pulled/called by user', error: error.message });
    }
};
