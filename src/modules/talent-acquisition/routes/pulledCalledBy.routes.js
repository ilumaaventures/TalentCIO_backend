const express = require('express');
const router = express.Router();
const pulledCalledByController = require('../controllers/pulledCalledByController/pulledCalledBy.controller');
const { protect } = require('../../../common/middleware/authMiddleware');
const { authorizeAny } = require('../../../common/middleware/authorize');
const { requireModule } = require('../../../common/middleware/moduleGuard');

const viewPermissions = [
    'ta.manage',
    'ta.config.view',
    'ta.config.edit',
    'ta.requisition.create',
    'ta.requisition.update',
    'ta.requisition.manage.assigned',
    'ta.requisition.manage.all',
    'ta.candidate.view',
    'ta.candidate.edit',
    'ta.candidate.manage.assigned',
    'ta.candidate.manage.all',
    'ta.create',
    'ta.edit',
    'ta.view',
    'ta.analytics.global',
    'ta.analytics.assigned'
];

const managePermissions = [
    'ta.manage',
    'ta.config.edit',
    'ta.requisition.create',
    'ta.requisition.update',
    'ta.requisition.manage.assigned',
    'ta.requisition.manage.all',
    'ta.candidate.manage.assigned',
    'ta.candidate.manage.all',
    'ta.create',
    'ta.edit'
];

router.use(protect);
router.use(requireModule('talentAcquisition'));

router.get('/', authorizeAny(viewPermissions), pulledCalledByController.getPulledCalledByUsers);
router.get('/available-users', authorizeAny(managePermissions), pulledCalledByController.getAvailableUsers);
router.post('/', authorizeAny(managePermissions), pulledCalledByController.addPulledCalledByUsers);
router.put('/', authorizeAny(managePermissions), pulledCalledByController.syncPulledCalledByUsers);
router.delete('/:userId', authorizeAny(managePermissions), pulledCalledByController.removePulledCalledByUser);

module.exports = router;
