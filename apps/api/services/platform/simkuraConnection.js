'use strict';

/**
 * This deployment's connection to Simkura as an installer ("Connect to Simkura" on the Integrations page).
 *
 * The handshake (Simkura Core docs/integrations/CONNECT_APP.md): Loudin starts a request, an admin approves it in the
 * Simkura dashboard, and Loudin collects an installer credential (`ic_…`) by polling. The credential is what the next
 * step uses to create end users and their API keys; it is separate from the fallback API key on the integration card.
 *
 * Stored in platform_config, outside the `integration.*` namespace (these are not editable fields):
 *   simkura_connect.deployment_id   random id, generated once; Simkura allows one installer per deployment id
 *   simkura_connect.pending         { request_id (encrypted), connect_url, admin_email, expires_at } while waiting for approval
 *   simkura_connect.connection      { credential (encrypted), last4, installer, instance_url, connected_at, login }
 *
 * `login` is how the admin who connected signs in to Simkura: the same email as their Loudin login, linked on the Simkura
 * approval page (never a copied password). { email, status: self|existing|invited|not_added, dashboard_url }.
 *
 * The credential and the request secret are encrypted with the same key as per-company Simkura keys
 * (KEY_ENCRYPTION_SECRET, else JWT_SECRET) and are never returned by any endpoint.
 */

const crypto = require('crypto');
const db = require('../../database/db');
const connect = require('../../hardware/simkura/connectClient');
const simkuraConfig = require('../../hardware/simkura/config/simkuraConfig');
const { upstreamErrorMessage } = require('../../hardware/simkura/simkuraClient');
const { _internal: { encrypt, decrypt } } = require('../tenancy/providerCredentials');

const K_DEPLOYMENT = 'simkura_connect.deployment_id';
const K_PENDING = 'simkura_connect.pending';
const K_CONNECTION = 'simkura_connect.connection';

async function read(key) {
  const { rows } = await db.query(`SELECT value FROM platform_config WHERE key = $1`, [key]);
  return rows[0] ? rows[0].value : null;
}
async function write(key, value) {
  await db.query(
    `INSERT INTO platform_config (key, value, updated_at) VALUES ($1, $2, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [key, value]
  );
}
async function remove(key) {
  await db.query(`DELETE FROM platform_config WHERE key = $1`, [key]);
}
async function readJson(key) {
  const raw = await read(key);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

async function deploymentId() {
  let id = await read(K_DEPLOYMENT);
  if (!id) {
    id = `loudin-${crypto.randomUUID()}`;
    await write(K_DEPLOYMENT, id);
  }
  return id;
}

/** Name and URL this deployment shows on Simkura's approval page, so the approver can tell what is asking. */
function describeDeployment() {
  const url = (process.env.FRONTEND_URL || '').replace(/\/+$/, '') || null;
  let host = null;
  try { host = url ? new URL(url).host : null; } catch { /* not a URL: leave unnamed */ }
  return {
    deploymentName: (process.env.LOUDIN_DEPLOYMENT_NAME || '').trim() || (host ? `Loudin (${host})` : 'Loudin'),
    deploymentUrl: url,
  };
}

/** What the UI shows. Never includes the credential or the request secret. */
async function getState(extra = {}) {
  const connection = await readJson(K_CONNECTION);
  let pending = await readJson(K_PENDING);
  if (pending && new Date(pending.expires_at) <= new Date()) {
    await remove(K_PENDING);
    pending = null;
    extra = { message: 'The approval link expired. Start again.', ...extra };
  }
  return {
    connected: !!connection,
    installer: connection ? connection.installer : null,
    instance_url: connection ? connection.instance_url : simkuraConfig.apiUrl,
    last4: connection ? connection.last4 : null,
    connected_at: connection ? connection.connected_at : null,
    login: connection ? connection.login || null : null,
    pending: pending
      ? { connect_url: pending.connect_url, expires_at: pending.expires_at, interval: pending.interval, admin_email: pending.admin_email || null }
      : null,
    ...extra,
  };
}

/**
 * Begin a connection: ask Simkura for an approval link. Replaces any request still waiting.
 * `admin` is the signed-in platform admin ({ email, name }); Simkura offers to add that email to the installer account.
 */
async function start(admin = {}) {
  const instanceUrl = simkuraConfig.apiUrl;
  let reply;
  try {
    reply = await connect.start({
      deploymentId: await deploymentId(), ...describeDeployment(),
      adminEmail: admin.email || null, adminName: admin.name || null,
    });
  } catch (err) {
    err.userMessage = `Could not reach Simkura at ${instanceUrl}: ${upstreamErrorMessage(err)}`;
    throw err;
  }
  await write(K_PENDING, JSON.stringify({
    request_id: encrypt(reply.request_id),
    connect_url: reply.connect_url,
    admin_email: admin.email || null,
    interval: reply.interval || 3,
    expires_at: new Date(Date.now() + (reply.expires_in || 900) * 1000).toISOString(),
  }));
  return getState();
}

/** One poll of Simkura. Safe to call repeatedly; on approval it stores the credential and clears the request. */
async function poll() {
  const pending = await readJson(K_PENDING);
  if (!pending) return getState();
  // Past its time: getState() discards it and says so; there is nothing left to collect.
  if (new Date(pending.expires_at) <= new Date()) return getState();
  let reply;
  try {
    reply = await connect.claim(decrypt(pending.request_id));
  } catch (err) {
    const status = err.response && err.response.status;
    if (status === 404 || status === 410) {
      await remove(K_PENDING);
      return getState({ message: 'The approval request is no longer valid. Start again.' });
    }
    // Simkura briefly unreachable: keep waiting, but say so.
    return getState({ message: `Could not check with Simkura: ${upstreamErrorMessage(err)}` });
  }
  if (reply.status !== 'approved') return getState();

  await write(K_CONNECTION, JSON.stringify({
    credential: encrypt(reply.credential),
    last4: reply.credential.slice(-4),
    installer: reply.installer,
    instance_url: simkuraConfig.apiUrl,
    connected_at: new Date().toISOString(),
    login: reply.admin
      ? { email: reply.admin.email, status: reply.admin.status || null, dashboard_url: reply.dashboard_url || null }
      : null,
  }));
  await remove(K_PENDING);
  return getState();
}

/** Abandon a request that is waiting for approval. */
async function cancel() {
  await remove(K_PENDING);
  return getState();
}

/** The stored installer credential in plaintext, for the provisioning calls. Null when not connected. */
async function credential() {
  const connection = await readJson(K_CONNECTION);
  return connection ? decrypt(connection.credential) : null;
}

/** Ask Simkura who this credential is. { ok, installer?, error? }; never throws. */
async function verify() {
  const cred = await credential();
  if (!cred) return { ok: false, error: 'Not connected' };
  try {
    const me = await connect.me(cred);
    return { ok: true, installer: me.installer, deployment: me.deployment };
  } catch (err) {
    const status = err.response && err.response.status;
    return {
      ok: false,
      status: status || null,
      error: status === 401 ? 'Simkura no longer accepts this credential. Disconnect and connect again.' : upstreamErrorMessage(err),
    };
  }
}

/** Forget the connection. Revokes the credential on Simkura first, best-effort, so it cannot be used elsewhere. */
async function disconnect() {
  let revoked = true;
  const cred = await credential().catch(() => null);
  if (cred) {
    try { await connect.disconnect(cred); } catch (err) {
      // 401 means Simkura already revoked it; anything else (offline) leaves it live there, so say so.
      revoked = !!(err.response && err.response.status === 401);
    }
  }
  await remove(K_CONNECTION);
  await remove(K_PENDING);
  return getState(revoked ? {} : { message: 'Disconnected here, but Simkura could not be reached to revoke the credential. Revoke it in the Simkura dashboard.' });
}

module.exports = { getState, start, poll, cancel, verify, disconnect, credential };
