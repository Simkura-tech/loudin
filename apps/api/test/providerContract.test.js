/**
 * Hardware provider conformance suite.
 *
 * Runs the same checks against every adapter, so "does my provider satisfy
 * the contract?" has one answer. To add yours, append a harness below (see
 * docs/integrations/adding-a-hardware-provider.md): give it an adapter, a
 * way to get a ctx whose vendor calls are faked, and the id of a device that
 * ctx can see.
 *
 * The contract itself is documented in hardware/provider.js.
 */

const { describe, test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

const provider = require('../hardware/provider');

// ── Harnesses ────────────────────────────────────────────────────────────────

function exampleHarness() {
  const adapter = require('../hardware/example/adapter');
  return {
    name: 'example',
    adapter,
    setup() { adapter._reset(); return { ctx: adapter.connect('conformance-site'), deviceId: 'example-conf-1' }; },
    // Make the vendor produce one event so poll() has something to return.
    produceEvent(ctx) { adapter._emit(ctx.secret, 'door.unlocked', 'example-conf-1', { door: 1 }); },
  };
}

/** A SimkuraClient stand-in: just the calls the adapter makes, all succeeding. */
function fakeSimkuraCtx() {
  const held = new Set();
  const dev = (id) => ({
    meta: { status: 'awake', lastSeen: '2026-12-01T00:00:00Z', deployed: true },
    device: { id, board: 'sb6', manufacturer: 'Acme', numDoors: 1, firmware: '1.2.3' },
    doors: [{ lock: { state: 'locked' }, counts: {} }],
    power: { state: 'active', batteryPct: 80 },
    capabilities: [], features: {}, supported: {},
  });
  const record = (op) => async () => ({ id: `cmd_${op}`, operation: op, status: 'queued' });
  let events = [];
  return {
    isAvailable: () => true,
    async getDevices() {
      return { devices: [{ device_id: 'dev-1', device_type: 'sb6', firmware_version: '1.2.3', status: 'online', last_seen: new Date(), profile: {} }] };
    },
    async getDevice(id) {
      if (id !== 'dev-1') throw Object.assign(new Error('nf'), { response: { status: 404 } });
      return dev(id);
    },
    async claimDevice(id) {
      if (held.has(id)) throw Object.assign(new Error('held'), { response: { status: 409 } });
      held.add(id);
    },
    unlockDoor: record('lock.unlock'), setLockState: record('lock.set-state'),
    configureDoor: record('lock.configure'), rebootDevice: record('device.reboot'),
    addCredential: record('credentials.add'), removeCredential: record('credentials.remove'),
    clearCredentials: record('credentials.clear'), addShift: record('shifts.add'),
    clearShifts: record('shifts.clear'), setDoorSchedule: record('schedule.set'),
    clearDoorSchedule: record('schedule.clear'), addHoliday: record('holidays.add'),
    clearHolidays: record('holidays.clear'),
    async listCommands() { return []; },
    async getEvents({ cursor }) {
      return { events, nextCursor: 'c-1', hasMore: false, cursor };
    },
    _setEvents(e) { events = e; },
  };
}

function simkuraHarness() {
  const adapter = require('../hardware/simkura/adapter');
  return {
    name: 'simkura',
    adapter,
    setup() { return { ctx: fakeSimkuraCtx(), deviceId: 'dev-1' }; },
    produceEvent(ctx) {
      ctx._setEvents([{ apiVersion: 'v2', id: 'evt_1', type: 'door.unlocked', deviceId: 'dev-1', door: 1, data: {} }]);
    },
  };
}

const harnesses = [simkuraHarness(), exampleHarness()];

// ── The suite ────────────────────────────────────────────────────────────────

for (const h of harnesses) {
  describe(`provider contract — ${h.name}`, () => {
    let ctx, deviceId;
    beforeEach(() => { ({ ctx, deviceId } = h.setup()); });
    const a = h.adapter;

    const isStep = (s) => s && typeof s.command === 'string' && ['ok', 'failed', 'skipped'].includes(s.status);

    test('is well-formed and registrable', () => {
      assert.deepEqual(provider.assertAdapter(a), []);
    });

    test('credentials: validate returns an error message or null, never throws', () => {
      const bad = a.credentials.validate('');
      assert.ok(bad === null || typeof bad === 'string');
      assert.equal(typeof a.credentials.label, 'string');
    });

    test('fleet.list → DeviceFacts', async () => {
      const list = await a.fleet.list(ctx);
      assert.ok(Array.isArray(list) && list.length > 0);
      for (const f of list) {
        assert.equal(typeof f.device_id, 'string');
        assert.equal(typeof f.columns, 'object');
      }
    });

    test('fleet.get → DeviceFacts; an unknown device throws with status 404', async () => {
      const f = await a.fleet.get(ctx, deviceId);
      assert.equal(f.device_id, deviceId);
      assert.equal(typeof f.columns, 'object');
      await assert.rejects(a.fleet.get(ctx, 'nope-nope'), (e) => e.status === 404);
    });

    test('fleet.claim: claiming twice throws with status 409', async () => {
      await a.fleet.claim(ctx, deviceId);
      await assert.rejects(a.fleet.claim(ctx, deviceId), (e) => e.status === 409);
    });

    test('fleet.lookup (optional): says whether a device is claimable, and what it is', async (t) => {
      if (typeof a.fleet.lookup !== 'function') return t.skip('provider has no lookup');
      const found = await a.fleet.lookup(ctx, deviceId);
      assert.equal(typeof found.claimable, 'boolean');
      if (found.facts) {
        assert.equal(typeof found.facts.device_id, 'string');
        assert.equal(typeof found.facts.columns, 'object');
      }
      const missing = await a.fleet.lookup(ctx, 'nope-nope');
      assert.equal(missing.claimable, false);
      assert.equal(typeof missing.reason, 'string'); // never reveals who else holds a device
    });

    test('commands.run → { status: done | queued }', async () => {
      for (const name of ['lock.unlock', 'lock.set-state', 'lock.configure', 'device.reboot']) {
        const r = await a.commands.run(ctx, deviceId, { name, payload: { state: 'locked', latchInterval: 5 } });
        assert.ok(['done', 'queued'].includes(r.status), `${name} → ${r.status}`);
        if (r.commandRef != null) assert.equal(typeof r.commandRef, 'string');
      }
    });

    test('access.* return steps and never throw for success', async () => {
      const cred = { id: 1, junction_id: 1, credential_type: 'HID', card_number: '1234', facility_code: '5', credential_value: null };
      const pin  = { id: 2, junction_id: 2, credential_type: 'pin', credential_value: '4321' };

      for (const r of [
        await a.access.addCredential(ctx, deviceId, cred),
        await a.access.addCredential(ctx, deviceId, pin),
        await a.access.removeCredential(ctx, deviceId, cred),
        await a.access.clearCredentials(ctx, deviceId),
      ]) {
        assert.equal(typeof r.ok, 'boolean');
        assert.ok(Array.isArray(r.steps) && r.steps.every(isStep));
        assert.equal(r.ok, true);
      }

      const shifts = [{ junction_id: 10, id: 1, start_time: '08:00:00', end_time: '17:00:00', days_of_week: [1, 2, 3] }];
      const holidays = [{ junction_id: 20, id: 1, start_datetime: '2026-12-25T00:00:00Z', end_datetime: '2026-12-26T00:00:00Z', access_mode: 'locked' }];
      for (const [fn, rows, junction] of [['replaceShifts', shifts, 10], ['replaceHolidays', holidays, 20]]) {
        const r = await a.access[fn](ctx, deviceId, rows);
        assert.ok(r.steps.every(isStep));
        assert.equal(r.cleared, true, `${fn}.cleared`);
        assert.equal(r.failure, null, `${fn}.failure`);
        assert.ok(r.submitted.some((s) => s.junctionId === junction), `${fn} reports the row it accepted`);
        const empty = await a.access[fn](ctx, deviceId, []);
        assert.equal(empty.cleared, true);
        assert.deepEqual(empty.submitted, []);
      }
    });

    test('events: feed.poll(null) → page; produced events come back normalized', async (t) => {
      if (typeof a.events.feed?.poll !== 'function') return t.skip('provider has no feed');
      const first = await a.events.feed.poll(ctx, null, { wait: 0, limit: 10 });
      assert.ok(Array.isArray(first.events));
      assert.equal(typeof first.hasMore, 'boolean');

      h.produceEvent(ctx);
      const page = await a.events.feed.poll(ctx, first.nextCursor, { wait: 0, limit: 10 });
      assert.ok(page.events.length >= 1);
      for (const e of page.events) {
        assert.equal(typeof e.event_type, 'string');
        assert.ok(e.event_id == null || typeof e.event_id === 'string');
        assert.equal(typeof e.data, 'object');
      }
    });
  });
}

describe('provider registry', () => {
  test('rejects an incomplete adapter, naming what is missing', () => {
    assert.throws(() => provider.register({ id: 'half', label: 'Half' }), /credentials\.label is required[\s\S]*fleet\.list/);
  });

  test('rejects bad ids and duplicates', () => {
    const ok = require('../hardware/example/adapter');
    assert.throws(() => provider.register({ ...ok, id: 'Bad Id' }), /slug/);
    provider.register({ ...ok, id: 'dupe-test' });
    try { assert.throws(() => provider.register({ ...ok, id: 'dupe-test' }), /already registered/); }
    finally { provider._unregister('dupe-test'); }
  });

  test('get() of an unknown provider throws', () => {
    assert.throws(() => provider.get('nope'), /Unknown hardware provider/);
  });
});
