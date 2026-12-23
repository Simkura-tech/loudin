/**
 * /api/companies — Platform Admin only. Tenant management surface.
 *
 * End-user admins use /api/workspace for their own company; this endpoint
 * is for Loudin staff to see every tenant on the platform.
 */

const express = require('express');

const { authenticate }        = require('../../middleware/core/auth');
const { requirePlatformAdmin } = require('../../middleware/core/rbac');
const { requireFeature }       = require('../../services/platform/featureFlags');
const {
  list, get, create, listUsers, listDevices,
  suspend, reactivate, cancel,
} = require('../../controllers/tenancy/companies');
const { platform: installerAccess } = require('../../controllers/tenancy/installers');
const simkuraKey = require('../../controllers/tenancy/simkuraKey');

const router = express.Router();

router.use(authenticate);
router.use(requirePlatformAdmin);

router.get ('/',                    list);
router.post('/',                    create);   // provision a company + invite its first Admin
router.get ('/:id',                 get);
router.get ('/:id/users',           listUsers);
router.get ('/:id/devices',         listDevices);
router.post('/:id/suspend',         suspend);
router.post('/:id/reactivate',      reactivate);
router.post('/:id/cancel',          cancel);

// An end user's own Simkura API key (controllers/tenancy/simkuraKey.js → admin).
router.get   ('/:id/simkura-key',    simkuraKey.admin.get);
router.put   ('/:id/simkura-key',    simkuraKey.admin.put);
router.delete('/:id/simkura-key',    simkuraKey.admin.remove);

// Installer access (controllers/tenancy/installers.js → platform.*). Gated by
// the platform `installers` feature — off refuses these routes with 403.
router.get   ('/:id/installers',          requireFeature('installers'), installerAccess.listForCustomer);
router.post  ('/:id/installers',          requireFeature('installers'), installerAccess.grant);
router.delete('/:id/installers/:grantId', requireFeature('installers'), installerAccess.revoke);
router.get   ('/:id/customers',           requireFeature('installers'), installerAccess.listForInstaller);

module.exports = router;

