'use strict';

/**
 * "Connect to Simkura": the handshake state machine (services/platform/simkuraConnection.js).
 * The database is an in-memory platform_config and the Simkura calls are recorded stubs — no network, no Postgres.
 */

process.env.DB_NAME     ??= 'test';
process.env.DB_PASSWORD ??= '';
process.env.JWT_SECRET  ??= 'unit-test-secret-unit-test-secret-1234';
process.env.FRONTEND_URL = 'http://localhost:8081';

const { describe, test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const db = require('../database/db');
const connect = require('../hardware/simkura/connectClient');
const svc = require('../services/platform/simkuraConnection');

let store;
let calls;

function httpError(status, message) {
  const e = new Error(message || `HTTP ${status}`);
  e.response = { status, data: { message } };
  return e;
}

beforeEach(() => {
  store = new Map();
  calls = [];
  db.query = async (sql, params) => {
    if (/^\s*SELECT value/i.test(sql)) return { rows: store.has(params[0]) ? [{ value: store.get(params[0]) }] : [] };
    if (/^\s*INSERT/i.test(sql)) { store.set(params[0], params[1]); return { rows: [] }; }
    if (/^\s*DELETE/i.test(sql)) { store.delete(params[0]); return { rows: [] }; }
    throw new Error(`unexpected sql: ${sql}`);
  };
  connect.start = async (body) => { calls.push(['start', body]); return { request_id: 'cr_secret', connect_url: 'http://simkura/connect?code=abc', expires_in: 900, interval: 3 }; };
  connect.claim = async (id) => { calls.push(['claim', id]); return { status: 'pending', interval: 3 }; };
  connect.me = async (c) => { calls.push(['me', c]); return { installer: { id: '7', name: 'Acme' }, deployment: { id: 'd' } }; };
  connect.disconnect = async (c) => { calls.push(['disconnect', c]); };
});

describe('start', () => {
  test('sends a stable deployment id, name and URL, and keeps the request secret encrypted', async () => {
    const s1 = await svc.start();
    assert.equal(s1.pending.connect_url, 'http://simkura/connect?code=abc');
    const [, body] = calls[0];
    assert.match(body.deploymentId, /^loudin-[0-9a-f-]{36}$/);
    assert.equal(body.deploymentUrl, 'http://localhost:8081');
    assert.match(body.deploymentName, /localhost:8081/);

    const stored = store.get('simkura_connect.pending');
    assert.ok(!stored.includes('cr_secret'), 'request secret must not be stored in plaintext');
    assert.equal(JSON.stringify(s1).includes('cr_secret'), false, 'secret must not be returned');

    await svc.start();
    assert.equal(calls[1][1].deploymentId, body.deploymentId, 'same deployment id on reconnect');
  });

  test("sends the signed-in admin's email so Simkura can link the logins", async () => {
    const state = await svc.start({ email: 'admin@acme.test', name: 'Ada Admin' });
    assert.equal(calls[0][1].adminEmail, 'admin@acme.test');
    assert.equal(calls[0][1].adminName, 'Ada Admin');
    assert.equal(state.pending.admin_email, 'admin@acme.test');
  });

  test('explains an unreachable Simkura', async () => {
    connect.start = async () => { throw Object.assign(new Error('getaddrinfo ENOTFOUND x'), {}); };
    await assert.rejects(svc.start(), (e) => /Could not reach Simkura/.test(e.userMessage));
    assert.equal(store.has('simkura_connect.pending'), false);
  });
});

describe('poll', () => {
  test('stays pending until approved', async () => {
    await svc.start();
    const s = await svc.poll();
    assert.equal(s.connected, false);
    assert.ok(s.pending);
    assert.deepEqual(calls.at(-1), ['claim', 'cr_secret']);
  });

  test('on approval stores the credential encrypted and clears the request', async () => {
    await svc.start();
    connect.claim = async () => ({ status: 'approved', credential: 'ic_test_SECRETVALUE1234', installer: { id: '7', name: 'Acme' } });
    const s = await svc.poll();
    assert.equal(s.connected, true);
    assert.deepEqual(s.installer, { id: '7', name: 'Acme' });
    assert.equal(s.last4, '1234');
    assert.equal(s.pending, null);
    assert.equal(JSON.stringify(s).includes('SECRETVALUE'), false);
    assert.equal(store.get('simkura_connect.connection').includes('SECRETVALUE'), false, 'credential must be encrypted at rest');
    assert.equal(store.has('simkura_connect.pending'), false);
    assert.equal(await svc.credential(), 'ic_test_SECRETVALUE1234');
  });

  test("keeps how the admin signs in to Simkura (same email, never a password)", async () => {
    await svc.start({ email: 'admin@acme.test' });
    connect.claim = async () => ({
      status: 'approved', credential: 'ic_test_abcdef0000', installer: { id: '7', name: 'Acme' },
      admin: { email: 'admin@acme.test', status: 'invited' }, dashboard_url: 'http://simkura/login?oem=x',
    });
    const s = await svc.poll();
    assert.deepEqual(s.login, { email: 'admin@acme.test', status: 'invited', dashboard_url: 'http://simkura/login?oem=x' });
    assert.equal(JSON.stringify(store.get('simkura_connect.connection')).includes('password'), false);
  });

  test('drops a request Simkura no longer knows (404/410) and says so', async () => {
    await svc.start();
    connect.claim = async () => { throw httpError(410, 'expired'); };
    const s = await svc.poll();
    assert.equal(s.pending, null);
    assert.match(s.message, /no longer valid/);
  });

  test('keeps waiting through a transient failure', async () => {
    await svc.start();
    connect.claim = async () => { throw httpError(503, 'down'); };
    const s = await svc.poll();
    assert.ok(s.pending, 'request is kept');
    assert.match(s.message, /Could not check with Simkura/);
  });

  test('an expired request is discarded without calling Simkura', async () => {
    await svc.start();
    store.set('simkura_connect.pending', JSON.stringify({ ...JSON.parse(store.get('simkura_connect.pending')), expires_at: new Date(Date.now() - 1000).toISOString() }));
    const before = calls.length;
    const s = await svc.poll();
    assert.equal(s.pending, null);
    assert.equal(calls.length, before);
    assert.match(s.message, /expired/);
  });
});

describe('connected', () => {
  async function connected() {
    await svc.start();
    connect.claim = async () => ({ status: 'approved', credential: 'ic_test_abcdef0000', installer: { id: '7', name: 'Acme' } });
    await svc.poll();
  }

  test('verify asks Simkura with the stored credential', async () => {
    await connected();
    const r = await svc.verify();
    assert.equal(r.ok, true);
    assert.deepEqual(calls.at(-1), ['me', 'ic_test_abcdef0000']);
  });

  test('verify reports a revoked credential', async () => {
    await connected();
    connect.me = async () => { throw httpError(401, 'no'); };
    const r = await svc.verify();
    assert.equal(r.ok, false);
    assert.match(r.error, /no longer accepts/);
  });

  test('disconnect revokes on Simkura and forgets locally', async () => {
    await connected();
    const s = await svc.disconnect();
    assert.deepEqual(calls.at(-1), ['disconnect', 'ic_test_abcdef0000']);
    assert.equal(s.connected, false);
    assert.equal(s.message, undefined);
    assert.equal(store.has('simkura_connect.connection'), false);
  });

  test('disconnect still forgets locally when Simkura is unreachable, and warns', async () => {
    await connected();
    connect.disconnect = async () => { throw httpError(503, 'down'); };
    const s = await svc.disconnect();
    assert.equal(s.connected, false);
    assert.match(s.message, /could not be reached/);
  });
});
