'use strict';

/**
 * Provisioning an end-user company on Simkura (services/platform/simkuraProvisioning.js): account, API key, webhook.
 * The database is a small in-memory fake and the Simkura calls are recorded stubs: no network, no Postgres.
 */

process.env.DB_NAME     ??= 'test';
process.env.DB_PASSWORD ??= '';
process.env.JWT_SECRET  ??= 'unit-test-secret-unit-test-secret-1234';

const { describe, test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const db = require('../database/db');
const connect = require('../hardware/simkura/connectClient');
const connection = require('../services/platform/simkuraConnection');
const keys = require('../services/tenancy/providerCredentials');
const settings = require('../services/platform/integrationSettings');
const svc = require('../services/platform/simkuraProvisioning');

let tables, calls, webhookUrl, activeKey, keyVerify;

const COMPANY = { id: 7, name: 'Acme Lofts', company_type: 'end_user', company_email: 'ops@acme.test', status: 'active', deleted_at: null };

beforeEach(() => {
  tables = { companies: [{ ...COMPANY }], accounts: [], webhooks: [] };
  calls = [];
  webhookUrl = 'https://loudin.example.com/api/webhooks/simkura';
  activeKey = null;
  keyVerify = { ok: true };

  db.query = async (sql, params = []) => {
    if (/FROM companies WHERE id/.test(sql)) return { rows: tables.companies.filter((c) => c.id === params[0]) };
    if (/FROM company_simkura_accounts WHERE company_id/.test(sql)) return { rows: tables.accounts.filter((a) => a.company_id === params[0]) };
    if (/INSERT INTO company_simkura_accounts/.test(sql)) { tables.accounts.push({ company_id: params[0], simkura_account_id: params[1], active: true }); return { rows: [] }; }
    if (/SELECT 1 FROM company_simkura_accounts WHERE company_id/.test(sql)) return { rows: tables.accounts.filter((a) => a.company_id === params[0]) };
    if (/FROM company_simkura_accounts a JOIN companies c ON c.id = a.company_id\s+WHERE a.company_id/.test(sql)) {
      return { rows: tables.accounts.filter((a) => a.company_id === params[0]).map((a) => {
        const c = tables.companies.find((x) => x.id === a.company_id);
        return { simkura_account_id: a.simkura_account_id, active: a.active, want_active: c.status === 'active' && !c.deleted_at };
      }) };
    }
    if (/UPDATE company_simkura_accounts SET active/.test(sql)) { tables.accounts.find((a) => a.company_id === params[0]).active = params[1]; return { rows: [] }; }
    if (/WHERE a.active <>/.test(sql)) {
      return { rows: tables.accounts.filter((a) => { const c = tables.companies.find((x) => x.id === a.company_id); return a.active !== (c.status === 'active' && !c.deleted_at); })
        .map((a) => ({ company_id: a.company_id })) };
    }
    if (/SELECT 1 FROM company_simkura_webhooks/.test(sql)) return { rows: tables.webhooks.filter((w) => w.company_id === params[0] && !w.revoked_at) };
    if (/INSERT INTO company_simkura_webhooks/.test(sql)) {
      tables.webhooks.push({ company_id: params[0], simkura_webhook_id: params[1], url: params[2], secret_ciphertext: params[3] });
      return { rows: [] };
    }
    if (/SELECT secret_ciphertext FROM company_simkura_webhooks/.test(sql)) {
      return { rows: tables.webhooks.filter((w) => w.simkura_webhook_id === params[0]).map((w) => ({ secret_ciphertext: w.secret_ciphertext })) };
    }
    throw new Error(`unexpected sql: ${sql}`);
  };
  require('../hardware/workers/discoveryWorker').discoverCompany = () => {}; // would query the database
  connection.credential = async () => 'ic_test_credential';
  settings.get = (integration, field) => (field === 'webhook_public_url' ? webhookUrl : null);
  keys.getActive = async () => activeKey;
  keys.setKey = async (companyId, o) => { calls.push(['setKey', companyId, o]); activeKey = { id: 1 }; return {}; };
  keys.verify = async () => keyVerify;
  connect.createEndUser = async (cred, body) => { calls.push(['createEndUser', cred, body]); return { end_user: { id: 'sk-acct-1', name: body.name }, created: true }; };
  connect.createApiKey = async (cred, id, body) => { calls.push(['createApiKey', id, body]); return { api_key: { id: 'k1', key: 'sk_test_PLAINKEY1234' } }; };
  connect.setEndUserActive = async (cred, id, active) => { calls.push(['setEndUserActive', id, active]); return { end_user: { id, active } }; };
  connect.createWebhook = async (cred, id, body) => { calls.push(['createWebhook', id, body]); return { webhook: { id: 'wh-1', url: body.url }, secret: 'whsec_PLAINSECRET' }; };
});

describe('ensureEndUser', () => {
  test('creates the account, its API key and its webhook, in that order', async () => {
    const r = await svc.ensureEndUser(7, { actorUserId: 3 });
    assert.deepEqual(r, { status: 'ok', company_id: 7, account: 'created', key: 'created', webhook: 'created' });
    assert.deepEqual(calls.map((c) => c[0]), ['createEndUser', 'createApiKey', 'setKey', 'createWebhook']);
    assert.deepEqual(calls[0][2], { name: 'Acme Lofts', external_id: '7', contact_email: 'ops@acme.test' });
    assert.equal(calls[1][1], 'sk-acct-1');
    assert.equal(calls[2][2].apiKey, 'sk_test_PLAINKEY1234');
    assert.equal(calls[2][2].userId, 3);
    assert.equal(calls[3][2].url, webhookUrl);
  });

  test('stores the webhook secret encrypted, and the receiver can read it back by webhook id', async () => {
    await svc.ensureEndUser(7);
    assert.equal(tables.webhooks.length, 1);
    assert.equal(tables.webhooks[0].secret_ciphertext.includes('PLAINSECRET'), false);
    assert.equal(await svc.webhookSecretFor('wh-1'), 'whsec_PLAINSECRET');
    assert.equal(await svc.webhookSecretFor('unknown'), null);
    assert.equal(await svc.webhookSecretFor(undefined), null);
  });

  test('does nothing for a company that is already fully set up', async () => {
    await svc.ensureEndUser(7);
    calls.length = 0;
    const r = await svc.ensureEndUser(7);
    assert.deepEqual(r, { status: 'ok', company_id: 7, account: 'existing', key: 'existing', webhook: 'existing' });
    assert.deepEqual(calls, []);
  });

  test('keeps a key the company entered itself, and still creates the account and webhook', async () => {
    activeKey = { id: 99 };
    const r = await svc.ensureEndUser(7);
    assert.equal(r.key, 'existing');
    assert.deepEqual(calls.map((c) => c[0]), ['createEndUser', 'createWebhook']);
  });

  test('creates no webhook without a public webhook URL', async () => {
    webhookUrl = null;
    const r = await svc.ensureEndUser(7);
    assert.equal(r.webhook, 'skipped');
    assert.equal(calls.some((c) => c[0] === 'createWebhook'), false);
  });

  test('a failure part-way keeps what was done, reports it, and the retry resumes', async () => {
    connect.createApiKey = async () => { throw Object.assign(new Error('boom'), { response: { status: 503, data: { message: 'Simkura is down' } } }); };
    const failed = await svc.ensureEndUser(7);
    assert.equal(failed.status, 'failed');
    assert.match(failed.error, /Simkura is down/);
    assert.equal(tables.accounts.length, 1, 'the account step was kept');

    calls.length = 0;
    connect.createApiKey = async (cred, id, body) => { calls.push(['createApiKey', id]); return { api_key: { key: 'sk_test_RETRY1234' } }; };
    const retry = await svc.ensureEndUser(7);
    assert.equal(retry.status, 'ok');
    assert.equal(retry.account, 'existing');
    assert.equal(retry.key, 'created');
    assert.deepEqual(calls.map((c) => c[0]), ['createApiKey', 'setKey', 'createWebhook']);
  });

  test('warns, but still finishes, when Simkura does not yet accept the new key', async () => {
    keyVerify = { ok: false, status: 403, error: 'API access is inactive until a payment method is added' };
    const r = await svc.ensureEndUser(7);
    assert.equal(r.status, 'ok');
    assert.match(r.warning, /does not accept it yet.*payment method/);
  });

  test('skips when not connected, and for anything that is not an end-user company', async () => {
    connection.credential = async () => null;
    assert.deepEqual(await svc.ensureEndUser(7), { status: 'skipped', reason: 'not_connected' });
    connection.credential = async () => 'ic_test_credential';
    tables.companies = [{ ...COMPANY, company_type: 'installer' }];
    assert.deepEqual(await svc.ensureEndUser(7), { status: 'skipped', reason: 'not_end_user' });
    tables.companies = [];
    assert.deepEqual(await svc.ensureEndUser(7), { status: 'skipped', reason: 'not_found' });
    assert.deepEqual(calls, []);
  });

  test('two events for one company set it up once', async () => {
    const [a, b] = await Promise.all([svc.ensureEndUser(7), svc.ensureEndUser(7)]);
    assert.equal(calls.filter((c) => c[0] === 'createEndUser').length, 1);
    assert.deepEqual(a, b);
  });
});

describe('onEvent', () => {
  const settle = () => new Promise((r) => setImmediate(r));

  test('sets up a company that was just created or signed up as an end user', async () => {
    svc.onEvent({ type: 'company.created', company: { id: 7, type: 'end_user' }, actor: { user_id: 3 } });
    await settle(); await settle();
    assert.equal(calls.some((c) => c[0] === 'createEndUser'), true);
  });

  test('ignores installers, other event types and malformed events', async () => {
    svc.onEvent({ type: 'company.created', company: { id: 7, type: 'installer' } });
    svc.onEvent({ type: 'device.added', company: { id: 7, type: 'end_user' } });
    svc.onEvent(null);
    svc.onEvent({ type: 'company.created' });
    await settle(); await settle();
    assert.deepEqual(calls, []);
  });
});

describe('status follows the company', () => {
  async function setUp() { await svc.ensureEndUser(7); calls.length = 0; }

  test('a company that is not active is not newly set up', async () => {
    tables.companies = [{ ...COMPANY, status: 'suspended' }];
    assert.deepEqual(await svc.ensureEndUser(7), { status: 'skipped', reason: 'inactive' });
    assert.deepEqual(calls, []);
  });

  for (const [what, patch] of [
    ['suspended', { status: 'suspended' }], ['canceled', { status: 'canceled' }], ['deleted', { deleted_at: new Date() }],
  ]) {
    test(`deactivates the Simkura account when the company is ${what}`, async () => {
      await setUp();
      Object.assign(tables.companies[0], patch);
      const r = await svc.syncStatus(7);
      assert.deepEqual(r, { status: 'ok', changed: true, active: false });
      assert.deepEqual(calls, [['setEndUserActive', 'sk-acct-1', false]]);
      assert.equal(tables.accounts[0].active, false, 'the state Simkura was told is remembered');
    });
  }

  test('reactivates it when the company is active again, and does nothing when nothing changed', async () => {
    await setUp();
    tables.companies[0].status = 'suspended';
    await svc.syncStatus(7);
    calls.length = 0;
    tables.companies[0].status = 'active';
    assert.deepEqual(await svc.syncStatus(7), { status: 'ok', changed: true, active: true });
    assert.deepEqual(calls, [['setEndUserActive', 'sk-acct-1', true]]);
    calls.length = 0;
    assert.deepEqual(await svc.syncStatus(7), { status: 'ok', changed: false, active: true });
    assert.deepEqual(calls, []);
  });

  test('a failed call is reported and left to be retried, the remembered state unchanged', async () => {
    await setUp();
    tables.companies[0].status = 'suspended';
    connect.setEndUserActive = async () => { throw Object.assign(new Error('x'), { response: { status: 503, data: { message: 'Simkura is down' } } }); };
    const r = await svc.syncStatus(7);
    assert.equal(r.status, 'failed');
    assert.match(r.error, /Simkura is down/);
    assert.equal(tables.accounts[0].active, true);

    connect.setEndUserActive = async (cred, id, active) => { calls.push(['setEndUserActive', id, active]); return {}; };
    const rec = await svc.reconcileStatus();
    assert.deepEqual(rec, { checked: 1, changed: 1, failed: 0 });
    assert.equal(tables.accounts[0].active, false);
  });

  test('reconcile catches a change made outside the API process, and skips when not connected', async () => {
    await setUp();
    tables.companies[0].status = 'canceled'; // e.g. the scheduled-cancellation script
    connection.credential = async () => null;
    assert.deepEqual(await svc.reconcileStatus(), { checked: 0, changed: 0, failed: 0 });
    connection.credential = async () => 'ic_test_credential';
    assert.deepEqual(await svc.reconcileStatus(), { checked: 1, changed: 1, failed: 0 });
  });

  test('onCompanyStateChanged syncs a company already on Simkura, and sets up one that is not', async () => {
    await setUp();
    tables.companies[0].status = 'suspended';
    assert.equal((await svc.onCompanyStateChanged(7)).changed, true);

    tables.accounts = [];
    tables.companies[0].status = 'active';
    calls.length = 0;
    const r = await svc.onCompanyStateChanged(7);
    assert.equal(r.status, 'ok');
    assert.equal(calls.some((c) => c[0] === 'createEndUser'), true);
  });

  test('skips when not connected or when the company has no account', async () => {
    assert.deepEqual(await svc.syncStatus(7), { status: 'skipped', reason: 'no_account' });
    connection.credential = async () => null;
    assert.deepEqual(await svc.syncStatus(7), { status: 'skipped', reason: 'not_connected' });
  });
});
