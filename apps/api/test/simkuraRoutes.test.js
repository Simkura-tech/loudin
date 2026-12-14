'use strict';

/**
 * Simkura client routes, status normalization, the event feed worker,
 * per-company key storage/resolution and the key controller's validation.
 * Pure unit tests — HTTP is a recorder and the database is patched, so no
 * network and no Postgres.
 */

process.env.DB_NAME     ??= 'test';
process.env.DB_PASSWORD ??= '';
process.env.JWT_SECRET  ??= 'unit-test-secret-unit-test-secret-1234';

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const db = require('../database/db');
const {
  SimkuraClient, normalizeSpine, normalizeStatus, normalizeApiUrl,
} = require('../hardware/simkura/simkuraClient');
const config = require('../hardware/simkura/config/simkuraConfig');
const { fieldsFromState } = require('../hardware/simkura/deviceState');

/** A client whose HTTP layer records requests and answers with `reply`. */
function recorder(reply = { data: {} }) {
  const c = new SimkuraClient({ apiUrl: 'https://acme.simkura.com', apiKey: 'k' });
  const calls = [];
  const rec = (method, url, data, cfg) => {
    calls.push({ method, url, data, params: cfg?.params, timeout: cfg?.timeout });
    return Promise.resolve(reply);
  };
  c.client = {
    request: (cfg) => rec(cfg.method, cfg.url, cfg.data, cfg),
    get:    (u, cfg) => rec('get', u, undefined, cfg),
    post:   (u, d, cfg) => rec('post', u, d, cfg),
    put:    (u, d, cfg) => rec('put', u, d, cfg),
    delete: (u, cfg) => rec('delete', u, undefined, cfg),
  };
  return { c, calls };
}

describe('Simkura — base URL', () => {
  test('host-only: trims, drops trailing slashes and a pasted /api', () => {
    assert.equal(normalizeApiUrl('https://acme.simkura.com'), 'https://acme.simkura.com');
    assert.equal(normalizeApiUrl('https://acme.simkura.com/'), 'https://acme.simkura.com');
    assert.equal(normalizeApiUrl('https://acme.simkura.com/api'), 'https://acme.simkura.com');
    assert.equal(normalizeApiUrl('  https://acme.simkura.com/api/  '), 'https://acme.simkura.com');
    assert.equal(normalizeApiUrl(undefined), undefined);
  });

  test('defaults to the Loudin community instance', () => {
    assert.equal(config.DEFAULT_API_URL, 'https://loudin.simkura.com');
    const c = new SimkuraClient({ apiKey: 'k' });
    assert.ok(c.apiUrl);
  });
});

describe('Simkura — status normalization', () => {
  test('awake / asleep are reachable; offline stays; the rest is unknown', () => {
    assert.equal(normalizeStatus('awake'), 'online');
    assert.equal(normalizeStatus('asleep'), 'online');
    assert.equal(normalizeStatus('online'), 'online');
    assert.equal(normalizeStatus('offline'), 'offline');
    assert.equal(normalizeStatus('unknown'), 'unknown');
    assert.equal(normalizeStatus(undefined), 'unknown');
  });

  test('normalizeSpine and state sync use it', () => {
    const item = (status) => ({ meta: { status }, device: { id: 'd1', board: 'SB6' } });
    assert.equal(normalizeSpine(item('awake')).status, 'online');
    assert.equal(normalizeSpine(item('asleep')).status, 'online');
    assert.equal(normalizeSpine(item('offline')).status, 'offline');
    const res = (status) => ({ meta: { status, lastSeen: null }, device: { id: 'd1' } });
    assert.equal(fieldsFromState(res('asleep')).status, 'online');
    assert.equal('status' in fieldsFromState(res('unknown')), false);
  });
});

describe('Simkura — command routes (device-addressed)', () => {
  const D = 'dev-1';
  const line = (x) => `${x.method} ${x.url}`;

  test('door-scoped commands: no door segment; ?door= only when not 1', async () => {
    const { c, calls } = recorder();
    await c.unlockDoor(D, 1);
    await c.unlockDoor(D, 2);
    await c.setLockState(D, 1, 'normal');
    await c.configureDoor(D, 1, { latchInterval: 5 });
    await c.setDoorSchedule(D, 3, [1, 2]);
    await c.clearDoorSchedule(D, 1);
    assert.deepEqual(calls.map(line), [
      'post /api/v2/devices/dev-1/unlock',
      'post /api/v2/devices/dev-1/unlock',
      'put /api/v2/devices/dev-1/lock-state',
      'patch /api/v2/devices/dev-1/lock-config',
      'put /api/v2/devices/dev-1/schedule',
      'delete /api/v2/devices/dev-1/schedule',
    ]);
    assert.deepEqual({ ...calls[0].params }, {});
    assert.deepEqual({ ...calls[1].params }, { door: 2 });
    assert.deepEqual({ ...calls[4].params }, { door: 3 });
    assert.deepEqual(calls[2].data, { state: 'normal' });
  });

  test('credentials, shifts and holidays take no door, even for door 2', async () => {
    const { c, calls } = recorder();
    await c.addCredential(D, 2, { type: '26-bit', cardNumber: 1, facilityCode: 2 });
    await c.removeCredential(D, 2, 24680, { type: 'pin' });
    await c.clearCredentials(D, 2);
    await c.addShift(D, 2, { shiftId: 1 });
    await c.clearShifts(D, 2);
    await c.addHoliday(D, 2, { holidayId: 1, start: 'a', end: 'b' });
    await c.clearHolidays(D, 2);
    assert.deepEqual(calls.map(line), [
      'post /api/v2/devices/dev-1/credentials',
      'delete /api/v2/devices/dev-1/credentials/24680',
      'delete /api/v2/devices/dev-1/credentials',
      'post /api/v2/devices/dev-1/shifts',
      'delete /api/v2/devices/dev-1/shifts',
      'post /api/v2/devices/dev-1/holidays',
      'delete /api/v2/devices/dev-1/holidays',
    ]);
    assert.deepEqual({ ...calls[1].params }, { type: 'pin' });
    assert.deepEqual({ ...calls[2].params }, { confirm: 'all' });
    for (const call of calls) assert.equal(call.params?.door, undefined);
  });

  test('device-level commands', async () => {
    const { c, calls } = recorder();
    await c.configureDevice(D, { batteryChemistry: 'lithium' });
    await c.rebootDevice(D);
    assert.deepEqual(calls.map(line), [
      'patch /api/v2/devices/dev-1/config',
      'post /api/v2/devices/dev-1/reboot',
    ]);
  });
});

describe('Simkura — webhook management (/api/v2)', () => {
  const cfg = { name: 'r', url: 'https://app.example.com/api/webhooks/simkura', payloadVersion: 'v2', active: true };

  test('create → { webhook, secret } from the top-level secret', async () => {
    const { c, calls } = recorder({ data: { webhook: { id: 'wh_1', url: cfg.url }, secret: 'whsec_abc' } });
    const out = await c.createWebhook(cfg);
    assert.equal(calls[0].url, '/api/v2/webhooks');
    assert.deepEqual(calls[0].data, cfg);
    assert.equal(out.secret, 'whsec_abc');
    assert.equal(out.webhook.id, 'wh_1');
  });

  test('rotate-secret answers { secret } alone', async () => {
    const { c, calls } = recorder({ data: { secret: 'whsec_new' } });
    const out = await c.regenerateWebhookSecret('wh_1');
    assert.equal(calls[0].url, '/api/v2/webhooks/wh_1/rotate-secret');
    assert.deepEqual(out, { webhook: null, secret: 'whsec_new' });
  });

  test('list / update', async () => {
    const { c } = recorder({ data: { webhooks: [{ id: 1, active: true, payloadVersion: 'v2' }] } });
    assert.equal((await c.listWebhooks())[0].payloadVersion, 'v2');
    const { c: u, calls } = recorder({ data: { webhook: { id: 'w', payloadVersion: 'v2' } } });
    await u.updateWebhook('w', { payloadVersion: 'v2' });
    assert.equal(calls[0].url, '/api/v2/webhooks/w');
  });
});

describe('Simkura — event feed client', () => {
  test('getEvents: cursor, limit, wait; HTTP timeout outlasts the long-poll', async () => {
    const { c, calls } = recorder({ data: { events: [], nextCursor: 'c2', hasMore: false } });
    const page = await c.getEvents({ cursor: 'c1', limit: 50, wait: 20000 });
    assert.equal(calls[0].url, '/api/v2/events');
    assert.deepEqual({ ...calls[0].params }, { limit: 50, cursor: 'c1', wait: 20000 });
    assert.ok(calls[0].timeout >= 30000);
    assert.equal(page.nextCursor, 'c2');
  });

  test('getEvents: wait is capped at 25000 and omitted when 0', async () => {
    const { c, calls } = recorder({ data: { events: [] } });
    await c.getEvents({ wait: 99999 });
    await c.getEvents({});
    assert.equal(calls[0].params.wait, 25000);
    assert.equal('wait' in calls[1].params, false);
    assert.equal('cursor' in calls[1].params, false);
  });
});

describe('Simkura — event feed worker', () => {
  const worker = require('../hardware/workers/eventFeedWorker');
  const ingest = require('../routes/webhooks')._internal;
  let realQuery, realInsert, store, inserted;

  beforeEach(() => {
    realQuery = db.query; realInsert = ingest.insertEvent;
    store = { cursor: null }; inserted = [];
    db.query = async (sql, params) => {
      if (/^\s*SELECT value/i.test(sql)) return { rows: store.cursor ? [{ value: store.cursor }] : [] };
      if (/INSERT INTO platform_config/i.test(sql)) { store.cursor = params[1]; return { rows: [] }; }
      throw new Error(`unexpected query: ${sql}`);
    };
    ingest.insertEvent = async (e) => { inserted.push(e); };
  });
  afterEach(() => { db.query = realQuery; ingest.insertEvent = realInsert; });

  const simkuraAdapter = require('../hardware/simkura/adapter');
  const feed = (...replies) => ({
    adapter: simkuraAdapter, provider: 'simkura', cursorKey: worker.CURSOR_KEY,
    ctx: { getEvents: async (args) => { feed.calls.push(args); const r = replies.shift(); if (r instanceof Error) throw r; return r; } },
  });
  feed.calls = [];
  beforeEach(() => { feed.calls = []; });

  test('fresh install starts from latest and stores the cursor without replaying', async () => {
    const r = await worker.pollOnce(feed({ events: [], nextCursor: 'cur-1', hasMore: false }), { wait: 0 });
    assert.equal(feed.calls[0].cursor, 'latest');
    assert.equal(store.cursor, 'cur-1');
    assert.deepEqual(r, { count: 0, hasMore: false });
  });

  test('ingests v2 envelopes through normalizeEvent, then advances the cursor', async () => {
    store.cursor = 'cur-1';
    const r = await worker.pollOnce(feed({
      events: [{ apiVersion: 'v2', id: 'evt_9', type: 'access.granted', category: 'access',
                 deviceId: 'dev-1', door: 1, timestamp: '2026-12-01T00:00:00Z', severity: 'info', data: {} }],
      nextCursor: 'cur-2', hasMore: true,
    }), { wait: 0 });
    assert.equal(feed.calls[0].cursor, 'cur-1');
    assert.equal(inserted.length, 1);
    assert.equal(inserted[0].event_type, 'access.granted');
    assert.equal(inserted[0].event_id, '9');
    assert.equal(inserted[0].device_id, 'dev-1');
    assert.equal(store.cursor, 'cur-2');
    assert.deepEqual(r, { count: 1, hasMore: true });
  });

  test('one failing insert is logged and skipped; the cursor still advances', async () => {
    store.cursor = 'cur-1';
    ingest.insertEvent = async (e) => { if (e.event_id === '1') throw new Error('boom'); inserted.push(e); };
    const quiet = console.error; console.error = () => {};
    try {
      await worker.pollOnce(feed({
        events: [
          { apiVersion: 'v2', id: 'evt_1', type: 'device.wake', deviceId: 'd' },
          { apiVersion: 'v2', id: 'evt_2', type: 'device.sleep', deviceId: 'd' },
        ],
        nextCursor: 'cur-3', hasMore: false,
      }), { wait: 0 });
    } finally { console.error = quiet; }
    assert.deepEqual(inserted.map((e) => e.event_id), ['2']);
    assert.equal(store.cursor, 'cur-3');
  });

  test('410 cursor_expired resumes from oldestCursor and polls again at once', async () => {
    store.cursor = 'ancient';
    const err = Object.assign(new Error('gone'), { response: { status: 410, data: { error: 'cursor_expired', oldestCursor: 'oldest-1' } } });
    const quiet = console.warn; console.warn = () => {};
    let r;
    try { r = await worker.pollOnce(feed(err), { wait: 0 }); } finally { console.warn = quiet; }
    assert.equal(store.cursor, 'oldest-1');
    assert.deepEqual(r, { count: 0, hasMore: true });
  });

  test('other errors propagate (the loop backs off)', async () => {
    const err = Object.assign(new Error('nope'), { response: { status: 502, data: {} } });
    await assert.rejects(worker.pollOnce(feed(err), { wait: 0 }), /nope/);
  });
});

describe('Per-account provider credentials', () => {
  const keys = require('../services/tenancy/providerCredentials');
  const { encrypt, decrypt } = keys._internal;
  let realQuery;
  const PLATFORM = require('../hardware/simkura').client;
  const adapter = require('../hardware/simkura/adapter');

  let realAvail;
  beforeEach(() => { realQuery = db.query; realAvail = PLATFORM.isAvailable; PLATFORM.isAvailable = () => true; });
  afterEach(() => {
    db.query = realQuery; PLATFORM.isAvailable = realAvail;
    delete process.env.SIMKURA_REQUIRE_COMPANY_KEYS;
    keys.invalidate(7);
  });

  test('encryption round-trips, is randomized, and rejects tampering', () => {
    const a = encrypt('sk_live_abcdefghijklmnop');
    const b = encrypt('sk_live_abcdefghijklmnop');
    assert.notEqual(a, b);
    assert.equal(decrypt(a), 'sk_live_abcdefghijklmnop');
    assert.ok(!a.includes('sk_live'));
    const raw = Buffer.from(a.slice(3), 'base64'); raw[raw.length - 1] ^= 1;
    assert.throws(() => decrypt(`v1:${raw.toString('base64')}`));
  });

  test('no key row → the platform client', async () => {
    db.query = async () => ({ rows: [] });
    assert.equal(await keys.ctxFor(adapter, 7), PLATFORM);
  });

  test('unclaimed device (no company) → the platform client without a lookup', async () => {
    db.query = async () => { throw new Error('should not query'); };
    assert.equal(await keys.ctxFor(adapter, null), PLATFORM);
  });

  test('a key row → a dedicated client built with the decrypted key, cached', async () => {
    let selects = 0;
    db.query = async (sql) => {
      if (/SELECT id, secret_ciphertext/i.test(sql)) { selects += 1; return { rows: [{ id: 3, secret_ciphertext: encrypt('sk_live_company_key_12345') }] }; }
      return { rows: [] }; // last_used_at touch
    };
    const c1 = await keys.ctxFor(adapter, 7);
    const c2 = await keys.ctxFor(adapter, 7);
    assert.notEqual(c1, PLATFORM);
    assert.equal(c1.apiKey, 'sk_live_company_key_12345'); // adapter.connect() built it from the decrypted secret
    assert.equal(c1, c2);
    assert.equal(selects, 1);
  });

  test('SIMKURA_REQUIRE_COMPANY_KEYS=true refuses a company with no key', async () => {
    process.env.SIMKURA_REQUIRE_COMPANY_KEYS = 'true';
    db.query = async () => ({ rows: [] });
    await assert.rejects(keys.ctxFor(adapter, 7), (err) => err.code === 'COMPANY_KEY_REQUIRED');
    // ...but a pool device with no company is still the platform's.
    assert.equal(await keys.ctxFor(adapter, null), PLATFORM);
  });

  test('setKey rejects malformed keys before touching the database', async () => {
    db.query = async () => { throw new Error('should not query'); };
    await assert.rejects(keys.setKey(7, { label: 'x', apiKey: 'short' }), (e) => e.status === 400);
    await assert.rejects(keys.setKey(7, { label: 'x', apiKey: 'has spaces in it 1234567' }), (e) => e.status === 400);
  });
});

describe('Workspace Simkura key controller', () => {
  const keys = require('../services/tenancy/providerCredentials');
  const ctl = require('../controllers/tenancy/simkuraKey');
  let realVerify, realGet;

  beforeEach(() => { realVerify = keys.verify; realGet = keys.getActive; });
  afterEach(() => { keys.verify = realVerify; keys.getActive = realGet; });

  function res() {
    const r = { code: 200, body: null };
    r.status = (c) => { r.code = c; return r; };
    r.json = (b) => { r.body = b; return r; };
    return r;
  }
  const user = (company_type) => ({ company_id: 7, user_id: 1, company_type });

  test('only customer workspaces hold a key', async () => {
    for (const t of ['platform', 'installer']) {
      const r = res(); await ctl.get({ user: user(t) }, r, assert.ifError);
      assert.equal(r.code, 400);
    }
  });

  test('GET never carries the key, only its metadata', async () => {
    keys.getActive = async () => ({ id: 1, label: 'Primary', last4: '2345', created_at: 'now', last_used_at: null });
    const r = res(); await ctl.get({ user: user('end_user') }, r, assert.ifError);
    assert.equal(r.body.configured, true);
    assert.equal(r.body.key.last4, '2345');
    assert.equal(JSON.stringify(r.body).includes('ciphertext'), false);
  });

  test('PUT: malformed key → 400; Simkura-rejected key → 400 before anything is stored', async () => {
    let r = res();
    await ctl.put({ user: user('end_user'), body: { api_key: 'short' } }, r, assert.ifError);
    assert.equal(r.code, 400);

    keys.verify = async () => ({ ok: false, status: 401, error: 'invalid key' });
    r = res();
    await ctl.put({ user: user('end_user'), body: { api_key: 'sk_live_valid_looking_key' } }, r, assert.ifError);
    assert.equal(r.code, 400);
    assert.match(r.body.message, /rejected/i);

    keys.verify = async () => ({ ok: false, status: null, error: 'ECONNREFUSED' });
    r = res();
    await ctl.put({ user: user('end_user'), body: { api_key: 'sk_live_valid_looking_key' } }, r, assert.ifError);
    assert.equal(r.code, 400);
    assert.match(r.body.message, /Could not verify/);
  });

  test('PUT: a saved key triggers discovery for that company; a rejected one does not', async () => {
    const disc = require('../hardware/workers/discoveryWorker');
    const realSet = keys.setKey, realDisc = disc.discoverCompany;
    const triggered = [];
    disc.discoverCompany = (companyId, provider) => { triggered.push([companyId, provider]); return Promise.resolve(); };
    keys.setKey = async () => ({ id: 5, label: 'Primary', last4: '2345', created_at: 'now', last_used_at: null });
    try {
      keys.verify = async () => ({ ok: false, status: 401 });
      await ctl.put({ user: user('end_user'), body: { api_key: 'sk_live_valid_looking_key' } }, res(), assert.ifError);
      assert.deepEqual(triggered, []);

      keys.verify = async () => ({ ok: true });
      const r = res();
      await ctl.put({ user: user('end_user'), body: { api_key: 'sk_live_valid_looking_key' } }, r, assert.ifError);
      assert.equal(r.code, 200);
      assert.deepEqual(triggered, [[7, 'simkura']]);
    } finally { keys.setKey = realSet; disc.discoverCompany = realDisc; }
  });
});

describe('Simkura integration descriptor', () => {
  const descriptor = require('../hardware/simkura/integration');
  const settings = require('../services/platform/integrationSettings');
  const { client } = require('../hardware/simkura');
  let realQuery, realPing, realGetEvents, realIsConfigured;

  beforeEach(() => {
    realQuery = db.query; realPing = client.ping; realGetEvents = client.getEvents;
    realIsConfigured = config.isConfigured;
    config.isConfigured = () => true;
  });
  afterEach(() => {
    db.query = realQuery; client.ping = realPing; client.getEvents = realGetEvents;
    config.isConfigured = realIsConfigured;
    delete process.env.SIMKURA_EVENTS;
    delete process.env.SIMKURA_WEBHOOK_SECRET;
  });

  test('declares the events_mode choice and hides webhook fields unless it is "webhook"', () => {
    const f = Object.fromEntries(descriptor.fields.map((x) => [x.field, x]));
    assert.deepEqual(f.events_mode.options.map((o) => o.value), ['feed', 'webhook']);
    for (const name of ['webhook_secret', 'webhook_public_url']) {
      assert.deepEqual(f[name].visibleWhen, { field: 'events_mode', equals: 'webhook' });
    }
    assert.ok(descriptor.sections.length >= 3);
  });

  test('settings.set accepts only the declared options', async () => {
    db.query = async () => ({ rows: [] });
    await assert.rejects(settings.set('simkura', { events_mode: 'carrier-pigeon' }), /must be one of: feed, webhook/);
    await settings.set('simkura', { events_mode: 'feed' });
    await settings.set('simkura', { events_mode: '' }); // clearing is always allowed
  });

  test('status: feed mode with the worker stopped warns; the pill names the mode', () => {
    const s = descriptor.status();
    assert.equal(s.events, 'Events: feed');
    assert.equal(s.notes[0].tone, 'warn');
    assert.match(s.notes[0].text, /not running/i);
  });

  test('status: webhook mode without a secret warns, with one is ready', () => {
    process.env.SIMKURA_EVENTS = 'webhook';
    let s = descriptor.status();
    assert.equal(s.events, 'Events: webhook');
    assert.match(s.notes[0].text, /signing secret/i);
    process.env.SIMKURA_WEBHOOK_SECRET = 'whsec_x';
    s = descriptor.status();
    assert.match(s.notes[0].text, /receiver is ready/i);
  });

  test('test(): feed mode also probes the feed; failure is reported, not thrown', async () => {
    client.ping = async () => ({ ok: true, latency_ms: 12 });
    client.getEvents = async () => { throw Object.assign(new Error('Request failed'), { response: { status: 404, data: {} } }); };
    const bad = await descriptor.test();
    assert.equal(bad.ok, true);
    assert.equal(bad.feed.ok, false);
    assert.equal(bad.feed.status, 404);

    client.getEvents = async () => ({ events: [], nextCursor: 'c' });
    assert.deepEqual((await descriptor.test()).feed, { ok: true });
  });

  test('test(): webhook mode does not touch the feed', async () => {
    process.env.SIMKURA_EVENTS = 'webhook';
    client.ping = async () => ({ ok: true, latency_ms: 5 });
    client.getEvents = async () => { throw new Error('should not be called'); };
    assert.equal((await descriptor.test()).feed, undefined);
  });
});

describe('Accounts: platform admin assigns an end user\'s key', () => {
  const keys = require('../services/tenancy/providerCredentials');
  const { admin } = require('../controllers/tenancy/simkuraKey');
  let realQuery, realVerify, realSet, realGet;

  beforeEach(() => { realQuery = db.query; realVerify = keys.verify; realSet = keys.setKey; realGet = keys.getActive; });
  afterEach(() => { db.query = realQuery; keys.verify = realVerify; keys.setKey = realSet; keys.getActive = realGet; });

  const res = () => {
    const r = { code: 200, body: null };
    r.status = (c) => { r.code = c; return r; };
    r.json = (b) => { r.body = b; return r; };
    return r;
  };
  const company = (type) => { db.query = async () => ({ rows: type ? [{ company_type: type }] : [] }); };
  const req = (extra = {}) => ({ user: { user_id: 1, company_type: 'platform' }, params: { id: '5' }, body: {}, ...extra });

  test('unknown account → 404; installer / platform → 400 (only end users hold a key)', async () => {
    company(null);
    let r = res(); await admin.get(req(), r, assert.ifError);
    assert.equal(r.code, 404);
    for (const t of ['installer', 'platform']) {
      company(t);
      r = res(); await admin.put(req({ body: { api_key: 'sk_live_valid_looking_key' } }), r, assert.ifError);
      assert.equal(r.code, 400);
      assert.match(r.body.message, /end-user/i);
    }
  });

  test('end user: verified, then stored against THAT company id', async () => {
    company('end_user');
    keys.verify = async () => ({ ok: true });
    let stored;
    keys.setKey = async (companyId, args) => { stored = { companyId, ...args };
      return { id: 9, label: args.label, last4: args.apiKey.slice(-4), created_at: 'now', last_used_at: null }; };
    const r = res();
    await admin.put(req({ body: { api_key: 'sk_live_valid_looking_key', label: 'Front office' } }), r, assert.ifError);
    assert.equal(r.code, 200);
    assert.equal(stored.companyId, 5);
    assert.equal(stored.userId, 1);
    assert.equal(r.body.key.last4, '_key');
  });

  test('a key Simkura rejects is never stored', async () => {
    company('end_user');
    keys.verify = async () => ({ ok: false, status: 401, error: 'bad key' });
    keys.setKey = async () => { throw new Error('must not store'); };
    const r = res();
    await admin.put(req({ body: { api_key: 'sk_live_valid_looking_key' } }), r, assert.ifError);
    assert.equal(r.code, 400);
  });
});

describe('Per-account fleet: sources, discovery, feed cursors', () => {
  const keys = require('../services/tenancy/providerCredentials');
  const hardware = require('../hardware/simkura');
  const worker = require('../hardware/workers/eventFeedWorker');
  let realQuery, realAvail, realReq;

  beforeEach(() => { realQuery = db.query; realAvail = hardware.client.isAvailable; realReq = hardware.config.requireCompanyKeys; });
  afterEach(() => {
    db.query = realQuery; hardware.client.isAvailable = realAvail;
    Object.defineProperty(hardware.config, 'requireCompanyKeys', { get: () => realReq, configurable: true });
  });
  const strict = (v) => Object.defineProperty(hardware.config, 'requireCompanyKeys', { get: () => v, configurable: true });

  test('listSources: one per company key, platform key last, dropped in strict mode', async () => {
    const enc = keys._internal.encrypt('sk_live_company_seven_key');
    db.query = async () => ({ rows: [{ id: 1, provider: 'simkura', company_id: 7, secret_ciphertext: enc }] });
    hardware.client.isAvailable = () => true;
    strict(false);
    let src = await keys.listSources();
    assert.deepEqual(src.map((s) => [s.id, s.companyId]), [['simkura/company:7', 7], ['simkura/platform', null]]);
    assert.notEqual(src[0].ctx, hardware.client);
    assert.equal(src[0].cursorKey, 'simkura_event_cursor:7');
    assert.equal(src[1].cursorKey, 'simkura_event_cursor');

    strict(true);
    src = await keys.listSources();
    assert.deepEqual(src.map((s) => s.id), ['simkura/company:7']);
    keys.invalidate(7);
  });

  test('feed cursor is stored per key, not shared', async () => {
    const saved = {};
    db.query = async (sql, params) => {
      if (/INSERT INTO platform_config/.test(sql)) saved[params[0]] = params[1];
      return { rows: [] };
    };
    const page = { events: [], nextCursor: 'c-9', hasMore: false };
    const source = { adapter: require('../hardware/simkura/adapter'), provider: 'simkura',
      cursorKey: `${worker.CURSOR_KEY}:7`, ctx: { getEvents: async () => page } };
    await worker.pollOnce(source, { wait: 0 });
    assert.deepEqual(Object.keys(saved), [`${worker.CURSOR_KEY}:7`]);
  });

  test('discovery adopts a device for the company whose key listed it', async () => {
    const disc = require('../hardware/workers/discoveryWorker');
    const enc = keys._internal.encrypt('sk_live_company_seven_key');
    const calls = [];
    db.query = async (sql, params) => {
      calls.push({ sql, params });
      if (/FROM company_provider_keys/.test(sql)) return { rows: [{ id: 1, provider: 'simkura', company_id: 7, secret_ciphertext: enc }] };
      if (/INSERT INTO devices/.test(sql)) return { rowCount: 0, rows: [] };
      return { rows: [], rowCount: 1 };
    };
    strict(true);
    const c = keys._internal;
    // Stub the one company client's network calls.
    const { SimkuraClient } = hardware;
    const origGet = SimkuraClient.prototype.getDevices;
    const origBoards = SimkuraClient.prototype.getBoards;
    SimkuraClient.prototype.getDevices = async () => ({ devices: [{ device_id: 'dev-1', status: 'online' }] });
    SimkuraClient.prototype.getBoards = async () => ({ boards: [] });
    const quiet = console.log; console.log = () => {};
    try {
      const r = await disc.tick();
      assert.equal(r.sources, 1);
      const adopt = calls.find((x) => /UPDATE devices SET company_id/.test(x.sql));
      assert.ok(adopt, 'adopts the device');
      assert.deepEqual(adopt.params, ['dev-1', 7]);
    } finally {
      console.log = quiet;
      SimkuraClient.prototype.getDevices = origGet; SimkuraClient.prototype.getBoards = origBoards;
      keys.invalidate(7); void c;
    }
  });

  test('discoverCompany lists only that company, and waits out a cycle in flight', async () => {
    const disc = require('../hardware/workers/discoveryWorker');
    const realList = keys.listSources;
    const listed = [];
    let release;
    const gate = new Promise((r) => { release = r; });
    const src = (companyId) => ({
      id: `simkura/company:${companyId}`, provider: 'simkura', companyId,
      adapter: { id: 'simkura', fleet: { list: async () => { listed.push(companyId); return []; } } },
      ctx: {},
    });
    let first = true;
    keys.listSources = async () => {
      if (first) { first = false; await gate; }   // the daily cycle is mid-flight
      return [src(7), src(8)];
    };
    db.query = async () => ({ rows: [], rowCount: 0 });
    const quiet = console.log; console.log = () => {};
    try {
      const daily = disc.tick();                  // holds the guard
      const pass = disc.discoverCompany(8);       // must wait, not return busy
      release();
      await daily;
      const r = await pass;
      assert.equal(r.busy, undefined);
      assert.equal(r.sources, 1);
      assert.deepEqual(listed, [7, 8, 8]);        // daily: both; the pass: company 8 only
    } finally { console.log = quiet; keys.listSources = realList; }
  });
});

describe('Review fixes', () => {
  test('webhook catch-all passes unknown providers on to later routers (e.g. billing /stripe)', async () => {
    const router = require('../routes/webhooks');
    const layer = router.stack.find((l) => l.route?.path === '/:provider');
    const handler = layer.route.stack[0].handle;
    let nexted = false;
    await handler({ params: { provider: 'stripe' }, headers: {}, body: Buffer.alloc(0) }, { status() { throw new Error('must not respond'); } }, () => { nexted = true; });
    assert.equal(nexted, true);
  });

  test('an unreadable stored secret surfaces as COMPANY_KEY_REQUIRED, not a 500', async () => {
    const keys = require('../services/tenancy/providerCredentials');
    const adapter = require('../hardware/simkura/adapter');
    const realQuery = db.query;
    db.query = async () => ({ rows: [{ id: 99, secret_ciphertext: 'v1:bm90LXZhbGlk' }] });
    try {
      await assert.rejects(keys.ctxFor(adapter, 4242), (e) => e.code === 'COMPANY_KEY_REQUIRED' && /re-enter/i.test(e.message));
    } finally { db.query = realQuery; }
  });

  test('invalidateAll drops cached connections so a new instance URL takes effect', async () => {
    const keys = require('../services/tenancy/providerCredentials');
    const adapter = require('../hardware/simkura/adapter');
    const enc = keys._internal.encrypt('sk_live_company_key_12345');
    const realQuery = db.query;
    db.query = async () => ({ rows: [{ id: 5, secret_ciphertext: enc }] });
    try {
      const a = await keys.ctxFor(adapter, 4243);
      keys.invalidateAll();
      const b = await keys.ctxFor(adapter, 4243);
      assert.notEqual(a, b);
    } finally { db.query = realQuery; keys.invalidate(4243); }
  });
});

describe('Add device: provider list + lookup', () => {
  const providers = require('../hardware');
  const keys = require('../services/tenancy/providerCredentials');
  const { lookupDevice, listProviders } = require('../controllers/access/devices');
  const { SimkuraClient } = require('../hardware/simkura');
  let realQuery, realGetDevice;

  beforeEach(() => {
    realQuery = db.query; realGetDevice = SimkuraClient.prototype.getDevice;
    if (!providers.has('example')) providers.register(require('../hardware/example/adapter'));
    require('../hardware/example/adapter')._reset();
  });
  afterEach(() => { db.query = realQuery; SimkuraClient.prototype.getDevice = realGetDevice; keys.invalidateAll(); });

  const res = () => { const r = { code: 200, body: null }; r.status = (c) => { r.code = c; return r; }; r.json = (b) => { r.body = b; return r; }; return r; };
  const req = (query) => ({ query, user: { company_id: 2, user_id: 1, company_type: 'end_user' } });

  /** db stub: `own` = providers the company holds a credential for; `device` = existing devices row. */
  function stubDb({ own = [], device = null } = {}) {
    db.query = async (sql, params) => {
      if (/FROM company_provider_keys/.test(sql)) {
        const row = own.includes(params[1]) ? [{ id: 1, secret_ciphertext: keys._internal.encrypt('lookup-site-0001') }] : [];
        return { rows: row };
      }
      if (/FROM devices WHERE device_id/.test(sql)) return { rows: device ? [device] : [] };
      if (/FROM device_boards/.test(sql)) return { rows: [] };
      return { rows: [] };
    };
  }

  test('listProviders: usable only with an own credential or a platform fallback', async () => {
    stubDb({ own: ['example'] });
    const r = res(); await listProviders(req({}), r, assert.ifError);
    const ex = r.body.providers.find((p) => p.id === 'example');
    assert.equal(ex.usable, true);
    assert.equal(ex.can_lookup, true);
    assert.equal(r.body.default, 'simkura');
  });

  test('a provider with lookup: claimable device comes back with its capabilities', async () => {
    stubDb({ own: ['example'] });
    const r = res();
    await lookupDevice(req({ device_id: 'example-look-1', provider: 'example' }), r, assert.ifError);
    // The fake site is named by the secret ('lookup-site-0001'), so its panel is example-look-1.
    assert.equal(r.body.status, 'claimable');
    assert.equal(r.body.device.num_doors, 2);
    assert.ok(r.body.device.capabilities.includes('lock-control'));
    assert.equal(r.body.device.features['door-position-sensing'], true);
  });

  test('a device nobody can find is unavailable, with a reason', async () => {
    stubDb({ own: ['example'] });
    const r = res();
    await lookupDevice(req({ device_id: 'ghost-1', provider: 'example' }), r, assert.ifError);
    assert.equal(r.body.status, 'unavailable');
    assert.match(r.body.reason, /No such device/);
  });

  test('no pre-claim lookup and not visible to the account → unverified (may still add)', async () => {
    stubDb({ own: ['simkura'] });
    SimkuraClient.prototype.getDevice = async () => { throw Object.assign(new Error('nf'), { response: { status: 404 } }); };
    const r = res();
    await lookupDevice(req({ device_id: 'some-unclaimed-id', provider: 'simkura' }), r, assert.ifError);
    assert.equal(r.code, 200);
    assert.equal(r.body.status, 'unverified');
    assert.equal(r.body.device, null);
    assert.match(r.body.reason, /still add it/);
  });

  test('already on this company\'s list → added; on another company\'s → unavailable', async () => {
    stubDb({ own: ['simkura'], device: { company_id: 2 } });
    let r = res(); await lookupDevice(req({ device_id: 'd1', provider: 'simkura' }), r, assert.ifError);
    assert.equal(r.body.status, 'added');
    stubDb({ own: ['simkura'], device: { company_id: 9 } });
    r = res(); await lookupDevice(req({ device_id: 'd1', provider: 'simkura' }), r, assert.ifError);
    assert.equal(r.body.status, 'unavailable');
  });

  test('device_id is required; unknown provider → 400', async () => {
    stubDb();
    let r = res(); await lookupDevice(req({}), r, assert.ifError);
    assert.equal(r.code, 400);
    r = res(); await lookupDevice(req({ device_id: 'x', provider: 'nope' }), r, assert.ifError);
    assert.equal(r.code, 400);
  });
});
