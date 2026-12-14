'use strict';

/**
 * "Connect to Simkura" — this deployment's installer connection (services/platform/simkuraConnection.js).
 * Mounted under /api/platform/simkura-connection (platform admin only).
 *
 *   GET    /           current state; if an approval is pending, polls Simkura once first, so the page's own refresh is
 *                      what completes the connection
 *   POST   /           start a connection -> state with pending.connect_url to open
 *   DELETE /pending    cancel a request waiting for approval
 *   POST   /verify     ask Simkura who the stored credential is
 *   POST   /provision  set up every end-user company not yet on Simkura (account, API key, webhook)
 *   DELETE /           disconnect
 */

const connection = require('../../services/platform/simkuraConnection');
const provisioning = require('../../services/platform/simkuraProvisioning');
const { recordAudit } = require('../../services/platform/audit');

async function get(req, res, next) {
  try {
    const wasConnected = (await connection.getState()).connected;
    const state = await connection.poll();
    if (!wasConnected && state.connected) {
      recordAudit(req, 'simkura_connection.connect', {
        target_type: 'integration', target_id: 'simkura',
        metadata: { installer_id: state.installer && state.installer.id, last4: state.last4 },
      });
    }
    return res.json(await withProvisioning(state));
  } catch (err) { return next(err); }
}

/** While connected, how many end-user companies are not fully set up on Simkura, and whether webhooks are in play. */
async function withProvisioning(state) {
  if (!state.connected) return state;
  return {
    ...state,
    provisioning: {
      pending: (await provisioning.pendingCompanyIds()).length,
      webhook_url: provisioning.webhookUrl(),
    },
  };
}

async function start(req, res, next) {
  try {
    const u = req.user || {};
    const name = [u.first_name, u.last_name].filter(Boolean).join(' ') || u.name || null;
    const state = await connection.start({ email: u.email ? String(u.email).trim().toLowerCase() : null, name });
    recordAudit(req, 'simkura_connection.start', { target_type: 'integration', target_id: 'simkura', metadata: {} });
    return res.status(201).json(state);
  } catch (err) {
    if (err.userMessage) return res.status(502).json({ error: 'Bad Gateway', message: err.userMessage });
    return next(err);
  }
}

async function cancel(req, res, next) {
  try { return res.json(await connection.cancel()); } catch (err) { return next(err); }
}

async function verify(req, res, next) {
  try { return res.json(await connection.verify()); } catch (err) { return next(err); }
}

async function provision(req, res, next) {
  try {
    const state = await connection.getState();
    if (!state.connected) return res.status(409).json({ error: 'Conflict', message: 'Connect to Simkura first.' });
    const summary = await provisioning.ensureAll({ actorUserId: req.user && req.user.user_id });
    recordAudit(req, 'simkura_connection.provision', {
      target_type: 'integration', target_id: 'simkura',
      metadata: { total: summary.total, ok: summary.ok, failed: summary.failed.length },
    });
    return res.json({ ...summary, state: await withProvisioning(await connection.getState()) });
  } catch (err) { return next(err); }
}

async function disconnect(req, res, next) {
  try {
    const state = await connection.disconnect();
    recordAudit(req, 'simkura_connection.disconnect', { target_type: 'integration', target_id: 'simkura', metadata: {} });
    return res.json(state);
  } catch (err) { return next(err); }
}

module.exports = { get, start, cancel, verify, provision, disconnect };
