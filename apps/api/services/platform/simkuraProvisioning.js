'use strict';

/**
 * Provision an end-user company on Simkura: the account, its own API key, and (when a public webhook URL is set) its own
 * webhook. Runs when this deployment is connected as a Simkura installer (services/platform/simkuraConnection.js) and an
 * end-user company is created, and on demand for companies that existed before the connection.
 *
 * Each step is idempotent and its result is saved before the next, so a failure part-way is simply retried:
 *   1. account   company_simkura_accounts  (Simkura returns the same account for the same external id)
 *   2. API key   company_provider_keys     (skipped when the company already has an active key of its own)
 *   3. webhook   company_simkura_webhooks  (skipped without a webhook public URL, or when one is already registered)
 *
 * The API key and webhook secret are returned by Simkura once; both are stored encrypted and never returned by any
 * Loudin endpoint. Provisioning never blocks or fails the request that created the company: it runs after it, and a
 * failure is logged and shown on the Integrations page, where it can be retried.
 *
 * STATUS follows the company. A company that is suspended, canceled or deleted here has its Simkura account deactivated
 * (nothing is deleted: its users cannot sign in there and its keys stop working); reactivating it reactivates the account.
 * company_simkura_accounts.active is the state Simkura was last told. syncStatus() reconciles one company right after a
 * lifecycle change; reconcileStatus() runs on a timer so changes made outside this process (the scheduled-cancellation
 * script) and calls that failed are caught up. A company that is not active is never newly provisioned.
 */

const db = require('../../database/db');
const connection = require('./simkuraConnection');
const connect = require('../../hardware/simkura/connectClient');
const keys = require('../tenancy/providerCredentials');
const settings = require('./integrationSettings');
const { upstreamErrorMessage } = require('../../hardware/simkura/simkuraClient');

const { encrypt, decrypt } = keys._internal;
const PROVIDER = 'simkura';

// A company being provisioned right now, so the two lifecycle events one signup can fire do not race.
const running = new Map();
const syncing = new Map();

/** The webhook URL Simkura should deliver to, or null when this deployment has no public one. */
function webhookUrl() {
  const url = settings.get('simkura', 'webhook_public_url');
  return url && String(url).trim() ? String(url).trim() : null;
}

async function runEnsure(companyId, { actorUserId = null } = {}) {
  const credential = await connection.credential();
  if (!credential) return { status: 'skipped', reason: 'not_connected' };

  const { rows: [company] } = await db.query(
    `SELECT id, name, company_type, company_email, status FROM companies WHERE id = $1 AND deleted_at IS NULL`, [companyId]
  );
  if (!company) return { status: 'skipped', reason: 'not_found' };
  if (company.company_type !== 'end_user') return { status: 'skipped', reason: 'not_end_user' };
  // Suspended or canceled: not set up now; reactivating it does that (onCompanyStateChanged).
  if (company.status !== 'active') return { status: 'skipped', reason: 'inactive' };

  const result = { status: 'ok', company_id: company.id, account: 'existing', key: 'existing', webhook: 'skipped' };

  // 1. The Simkura account.
  let { rows: [account] } = await db.query(
    `SELECT simkura_account_id FROM company_simkura_accounts WHERE company_id = $1`, [company.id]
  );
  if (!account) {
    const r = await connect.createEndUser(credential, {
      name: company.name, external_id: String(company.id), contact_email: company.company_email || undefined,
    });
    await db.query(
      `INSERT INTO company_simkura_accounts (company_id, simkura_account_id) VALUES ($1, $2)
       ON CONFLICT (company_id) DO NOTHING`,
      [company.id, r.end_user.id]
    );
    account = { simkura_account_id: r.end_user.id };
    result.account = 'created';
  }
  const accountId = account.simkura_account_id;

  // 2. Its API key, unless the company already has one (entered by hand, or from an earlier run).
  if (!(await keys.getActive(company.id, PROVIDER))) {
    const r = await connect.createApiKey(credential, accountId, { name: 'Loudin' });
    await keys.setKey(company.id, { provider: PROVIDER, label: 'Loudin (provisioned)', apiKey: r.api_key.key, userId: actorUserId });
    result.key = 'created';
    // The key can be refused until the installer has a payment method on Simkura; the account is still set up.
    const probe = await keys.verify(PROVIDER, r.api_key.key);
    if (!probe.ok) result.warning = `Simkura issued the key but does not accept it yet: ${probe.error || `HTTP ${probe.status}`}`;
    // Pull the company's devices now rather than at the next daily cycle (fire and forget).
    try { require('../../hardware/workers/discoveryWorker').discoverCompany(company.id, PROVIDER); } catch { /* best effort */ }
  }

  // 3. Its webhook, when this deployment has somewhere for Simkura to deliver.
  const url = webhookUrl();
  if (url) {
    const { rows } = await db.query(
      `SELECT 1 FROM company_simkura_webhooks WHERE company_id = $1 AND revoked_at IS NULL`, [company.id]
    );
    if (rows.length === 0) {
      const r = await connect.createWebhook(credential, accountId, { url, name: 'Loudin' });
      await db.query(
        `INSERT INTO company_simkura_webhooks (company_id, simkura_webhook_id, url, secret_ciphertext)
         VALUES ($1, $2, $3, $4)`,
        [company.id, r.webhook.id, url, encrypt(r.secret)]
      );
      result.webhook = 'created';
    } else {
      result.webhook = 'existing';
    }
  }
  return result;
}

/**
 * Make sure one end-user company is fully set up on Simkura. Resolves a result object; never throws.
 * { status: 'ok'|'skipped'|'failed', account, key, webhook, warning?, error? }
 */
async function ensureEndUser(companyId, options = {}) {
  const id = Number(companyId);
  if (running.has(id)) return running.get(id);
  const work = (async () => {
    try {
      return await runEnsure(id, options);
    } catch (err) {
      const message = upstreamErrorMessage(err, err.message);
      console.error(`[simkura-provisioning] company ${id} failed: ${message}`);
      return { status: 'failed', company_id: id, error: message };
    } finally {
      running.delete(id);
    }
  })();
  running.set(id, work);
  return work;
}

/** Lifecycle-event hook (integrations/events.js): a new end-user company has appeared. */
function onEvent(envelope) {
  if (!envelope || !['company.created', 'company.signed_up'].includes(envelope.type)) return;
  if (!envelope.company || envelope.company.type !== 'end_user') return;
  void ensureEndUser(envelope.company.id, { actorUserId: envelope.actor?.user_id ?? null });
}

/**
 * End-user companies not fully set up: no Simkura account, no API key, or (with a webhook URL) no webhook.
 * Companies that entered their own key by hand are not counted for the key, only for the account.
 */
async function pendingCompanyIds() {
  const withWebhook = !!webhookUrl();
  const { rows } = await db.query(
    `SELECT c.id
       FROM companies c
       LEFT JOIN company_simkura_accounts a ON a.company_id = c.id
       WHERE c.company_type = 'end_user' AND c.deleted_at IS NULL AND c.status = 'active'
         AND (
               a.company_id IS NULL
            OR NOT EXISTS (SELECT 1 FROM company_provider_keys k WHERE k.company_id = c.id AND k.provider = 'simkura' AND k.revoked_at IS NULL)
            ${withWebhook ? `OR NOT EXISTS (SELECT 1 FROM company_simkura_webhooks w WHERE w.company_id = c.id AND w.revoked_at IS NULL)` : ''}
         )
       ORDER BY c.id`
  );
  return rows.map((r) => r.id);
}

/** Set up every pending company, one at a time. Resolves { total, ok, failed: [{ company_id, error }], warnings }. */
async function ensureAll({ actorUserId = null } = {}) {
  const ids = await pendingCompanyIds();
  const summary = { total: ids.length, ok: 0, failed: [], warnings: [] };
  for (const id of ids) {
    const r = await ensureEndUser(id, { actorUserId });
    if (r.status === 'failed') summary.failed.push({ company_id: id, error: r.error });
    else if (r.status === 'ok') {
      summary.ok += 1;
      if (r.warning) summary.warnings.push({ company_id: id, warning: r.warning });
    }
  }
  return summary;
}

// ── Status follows the company ───────────────────────────────────────────────

const WANT_ACTIVE_SQL = `(c.status = 'active' AND c.deleted_at IS NULL)`;

/**
 * Bring one company's Simkura account in line with the company: deactivated when the company is suspended, canceled or
 * deleted, active otherwise. Resolves { status: 'ok'|'skipped'|'failed', changed?, active?, error? }; never throws.
 */
async function syncStatus(companyId) {
  const id = Number(companyId);
  if (syncing.has(id)) return syncing.get(id);
  const work = (async () => {
    try {
      const credential = await connection.credential();
      if (!credential) return { status: 'skipped', reason: 'not_connected' };
      const { rows: [row] } = await db.query(
        `SELECT a.simkura_account_id, a.active, ${WANT_ACTIVE_SQL} AS want_active
           FROM company_simkura_accounts a JOIN companies c ON c.id = a.company_id
          WHERE a.company_id = $1`, [id]
      );
      if (!row) return { status: 'skipped', reason: 'no_account' };
      if (row.active === row.want_active) return { status: 'ok', changed: false, active: row.active };

      await connect.setEndUserActive(credential, row.simkura_account_id, row.want_active);
      await db.query(`UPDATE company_simkura_accounts SET active = $2 WHERE company_id = $1`, [id, row.want_active]);
      return { status: 'ok', changed: true, active: row.want_active };
    } catch (err) {
      const message = upstreamErrorMessage(err, err.message);
      console.error(`[simkura-provisioning] status sync for company ${id} failed: ${message}`);
      return { status: 'failed', company_id: id, error: message };
    } finally {
      syncing.delete(id);
    }
  })();
  syncing.set(id, work);
  return work;
}

/**
 * Call after a company's lifecycle changes (suspend, reactivate, cancel). Fire and forget; never throws.
 * A company already on Simkura has its status synced; one that is not yet (it was suspended before ever being set up,
 * and has now been reactivated) is set up.
 */
async function onCompanyStateChanged(companyId) {
  try {
    const { rows } = await db.query(`SELECT 1 FROM company_simkura_accounts WHERE company_id = $1`, [Number(companyId)]);
    if (rows.length > 0) return await syncStatus(companyId);
    return await ensureEndUser(companyId);
  } catch (err) {
    console.error(`[simkura-provisioning] state change for company ${companyId} failed: ${err.message}`);
    return { status: 'failed', error: err.message };
  }
}

/** Every company whose Simkura account is in a different state from the company. */
async function reconcileStatus() {
  if (!(await connection.credential())) return { checked: 0, changed: 0, failed: 0 };
  const { rows } = await db.query(
    `SELECT a.company_id FROM company_simkura_accounts a JOIN companies c ON c.id = a.company_id
      WHERE a.active <> ${WANT_ACTIVE_SQL} ORDER BY a.company_id LIMIT 200`
  );
  const out = { checked: rows.length, changed: 0, failed: 0 };
  for (const { company_id: id } of rows) {
    const r = await syncStatus(id);
    if (r.status === 'failed') out.failed += 1;
    else if (r.changed) out.changed += 1;
  }
  if (out.checked) console.log(`[simkura-provisioning] status reconcile: ${out.changed} changed, ${out.failed} failed of ${out.checked}`);
  return out;
}

const STATUS_SYNC_ENABLED = process.env.SIMKURA_STATUS_SYNC_ENABLED !== 'false';
const STATUS_SYNC_INTERVAL_MS = parseInt(process.env.SIMKURA_STATUS_SYNC_INTERVAL_MS, 10) || 5 * 60 * 1000;
let statusTimer = null;

function startStatusSync() {
  if (!STATUS_SYNC_ENABLED || statusTimer) return;
  const tick = () => reconcileStatus()
    .catch((err) => console.error(`[simkura-provisioning] status reconcile failed: ${err.message}`))
    .finally(() => { statusTimer = setTimeout(tick, STATUS_SYNC_INTERVAL_MS); statusTimer.unref?.(); });
  statusTimer = setTimeout(tick, 60 * 1000);
  statusTimer.unref?.();
}

function stopStatusSync() {
  if (statusTimer) { clearTimeout(statusTimer); statusTimer = null; }
}

// ── Webhook receiver ──────────────────────────────────────────────────────────

/** The signing secret of a per-account webhook Simkura named in X-Webhook-ID, or null (use the global secret). */
async function webhookSecretFor(webhookId) {
  if (!webhookId) return null;
  try {
    const { rows } = await db.query(
      `SELECT secret_ciphertext FROM company_simkura_webhooks WHERE simkura_webhook_id = $1 AND revoked_at IS NULL`,
      [String(webhookId)]
    );
    return rows[0] ? decrypt(rows[0].secret_ciphertext) : null;
  } catch (err) {
    console.error('[simkura-provisioning] webhook secret lookup failed:', err.message);
    return null;
  }
}

module.exports = {
  ensureEndUser, ensureAll, onEvent, pendingCompanyIds, webhookSecretFor, webhookUrl,
  syncStatus, onCompanyStateChanged, reconcileStatus, startStatusSync, stopStatusSync,
};
