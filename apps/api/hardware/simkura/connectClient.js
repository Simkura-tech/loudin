'use strict';

/**
 * Client for Simkura's "connect an app" handshake (Simkura Core: docs/integrations/CONNECT_APP.md).
 *
 * Deliberately separate from SimkuraClient: connecting happens BEFORE Loudin has any credential, and SimkuraClient is
 * inert without an API key. These calls need only the instance URL.
 *
 *   start(...)        POST /api/connect/start   -> { request_id, connect_url, expires_in, interval }
 *   claim(requestId)  POST /api/connect/token   -> { status: 'pending' } | { status: 'approved', credential, installer }
 *   me(credential)    GET  /api/provision/me    -> { installer, deployment }
 *   disconnect(cred)  DELETE /api/provision/connection
 *   createEndUser(cred, body)         POST /api/provision/end-users                    (idempotent on external_id)
 *   createApiKey(cred, id, body)      POST /api/provision/end-users/:id/api-keys       (key returned once)
 *   createWebhook(cred, id, body)     POST /api/provision/end-users/:id/webhooks       (secret returned once)
 *   setEndUserActive(cred, id, bool)  POST /api/provision/end-users/:id/(de)activate   (idempotent)
 *
 * Errors are the axios errors; use upstreamErrorMessage() for display and err.response.status to branch.
 */

const axios = require('axios');
const config = require('./config/simkuraConfig');
const { normalizeApiUrl } = require('./simkuraClient');

function http() {
  return axios.create({
    baseURL: normalizeApiUrl(config.apiUrl),
    timeout: config.timeout,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function start({ deploymentId, deploymentName, deploymentUrl, adminEmail, adminName }) {
  const r = await http().post('/api/connect/start', {
    deployment_id: deploymentId,
    deployment_name: deploymentName,
    ...(deploymentUrl ? { deployment_url: deploymentUrl } : {}),
    // The admin setting this up: Simkura offers to add the same email to the installer account, one login for both.
    ...(adminEmail ? { admin_email: adminEmail, ...(adminName ? { admin_name: adminName } : {}) } : {}),
  });
  return r.data;
}

/** One poll. Resolves { status: 'pending', ... } on 202, the approved body on 200; rejects on 4xx/5xx. */
async function claim(requestId) {
  const r = await http().post('/api/connect/token', { request_id: requestId });
  return r.data;
}

async function me(credential) {
  const r = await http().get('/api/provision/me', { headers: { Authorization: `Bearer ${credential}` } });
  return r.data;
}

async function disconnect(credential) {
  await http().delete('/api/provision/connection', { headers: { Authorization: `Bearer ${credential}` } });
}

const bearer = (credential) => ({ headers: { Authorization: `Bearer ${credential}` } });

/** -> { end_user: { id, name, external_id }, created } */
async function createEndUser(credential, body) {
  const r = await http().post('/api/provision/end-users', body, bearer(credential));
  return r.data;
}

/** -> { api_key: { id, key, prefix, scopes } } */
async function createApiKey(credential, endUserId, body = {}) {
  const r = await http().post(`/api/provision/end-users/${encodeURIComponent(endUserId)}/api-keys`, body, bearer(credential));
  return r.data;
}

/** -> { webhook: { id, url }, secret, warning? } */
async function createWebhook(credential, endUserId, body) {
  const r = await http().post(`/api/provision/end-users/${encodeURIComponent(endUserId)}/webhooks`, body, bearer(credential));
  return r.data;
}

/** Deactivate (active=false) or reactivate an end user. Nothing is deleted. -> { end_user: { id, active } } */
async function setEndUserActive(credential, endUserId, active) {
  const r = await http().post(
    `/api/provision/end-users/${encodeURIComponent(endUserId)}/${active ? 'activate' : 'deactivate'}`, {}, bearer(credential)
  );
  return r.data;
}

module.exports = { start, claim, me, disconnect, createEndUser, createApiKey, createWebhook, setEndUserActive };
