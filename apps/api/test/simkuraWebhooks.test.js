'use strict';

/**
 * Inbound Simkura webhook receiver — signature gate over HTTP, event
 * pipeline via the module internals (the route ACKs before inserting, so
 * HTTP-level assertions on storage would race).
 *
 * Requires a running local PostgreSQL with the DB seeded (npm run db:reset).
 */

process.env.SIMKURA_WEBHOOK_SECRET = 'test-webhook-secret';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const request = require('supertest');

const app = require('../server');
const { pool, query } = require('../database/db');
const { insertEvent, applyEventToDeviceState, eventSeverity, normalizeEvent } =
  require('../routes/webhooks')._internal;

const SECRET = 'test-webhook-secret';
// Legacy v1 scheme: bare hex HMAC of the body.
const sign = (body) => crypto.createHmac('sha256', SECRET).update(body).digest('hex');
// v2 scheme: timestamp-bound (t=<unix>,v2=<hmac of "t.body">).
const signV2 = (body, t = Math.floor(Date.now() / 1000)) =>
  `t=${t},v2=${crypto.createHmac('sha256', SECRET).update(`${t}.${body}`).digest('hex')}`;

let hwId;            // a seeded device to mutate
let seq = 0;
const eid = () => `test-evt-${Date.now()}-${seq++}`;

const deviceRow = async () => (await query(
  `SELECT status, door_state, battery_health, battery_percent, last_seen
     FROM devices WHERE device_id = $1`, [hwId])).rows[0];

describe('Simkura webhooks — receiver', () => {
  before(async () => {
    const { rows } = await query(
      `SELECT device_id FROM devices WHERE deleted_at IS NULL AND company_id IS NOT NULL ORDER BY id LIMIT 1`);
    hwId = rows[0].device_id;
  });

  after(async () => {
    await query(`DELETE FROM device_events WHERE simkura_event_id LIKE 'test-evt-%'`);
    await pool.end();
  });

  test('missing / wrong signature → 401; valid → 200 ack', async () => {
    const body = JSON.stringify({ event_type: 'device.wake', event_id: eid(), device_id: hwId });
    const r1 = await request(app).post('/api/webhooks/simkura')
      .set('Content-Type', 'application/json').send(body);
    assert.equal(r1.status, 401);

    const r2 = await request(app).post('/api/webhooks/simkura')
      .set('Content-Type', 'application/json')
      .set('X-Webhook-Signature', 'deadbeef'.repeat(8)).send(body);
    assert.equal(r2.status, 401);

    const r3 = await request(app).post('/api/webhooks/simkura')
      .set('Content-Type', 'application/json')
      .set('X-Webhook-Signature', sign(body)).send(body);
    assert.equal(r3.status, 200);
    assert.equal(r3.body.received, true);
  });

  test('v2 signature: fresh accepted, stale/tampered rejected; v2 envelope acks with the bare id', async () => {
    const body = JSON.stringify({
      apiVersion: 'v2', id: `evt_${eid()}`, type: 'device.wake',
      deviceId: hwId, severity: 'info', data: {},
    });

    const ok = await request(app).post('/api/webhooks/simkura')
      .set('Content-Type', 'application/json')
      .set('X-Webhook-Signature', signV2(body)).send(body);
    assert.equal(ok.status, 200);
    assert.ok(!String(ok.body.event_id).startsWith('evt_'), 'ack carries the normalized id');

    const stale = await request(app).post('/api/webhooks/simkura')
      .set('Content-Type', 'application/json')
      .set('X-Webhook-Signature', signV2(body, Math.floor(Date.now() / 1000) - 400)).send(body);
    assert.equal(stale.status, 401, 'outside the tolerance window');

    const tampered = await request(app).post('/api/webhooks/simkura')
      .set('Content-Type', 'application/json')
      .set('X-Webhook-Signature', signV2(body + ' ')).send(body);
    assert.equal(tampered.status, 401);
  });

  test('normalizeEvent: v2 envelope maps onto the internal shape; v1 passes through', () => {
    const v2 = {
      apiVersion: 'v2', id: 'evt_48291', type: 'command.sent',
      category: 'command', deviceId: 'nrf-1', door: 1,
      timestamp: '2026-09-01T14:22:11.000Z', severity: 'info',
      data: { operation: 'lock.unlock', commandRef: 'cmd_991', door: 1 },
    };
    const n = normalizeEvent(v2, { webhookId: '12' });
    assert.equal(n.event_type, 'command.sent');
    assert.equal(n.event_category, 'command');
    assert.equal(n.device_id, 'nrf-1');
    assert.equal(n.event_id, '48291', 'evt_ prefix stripped for cross-shape dedupe');
    assert.equal(n.webhook_id, '12');
    assert.deepEqual(n.metadata, { severity: 'info', door: 1 });
    assert.deepEqual(n.data, v2.data);
    assert.ok(!('isTest' in n));

    const test2 = normalizeEvent({ apiVersion: 'v2', type: 'device.wake', isTest: true });
    assert.equal(test2.isTest, true);

    const v1 = { event_type: 'device.wake', event_id: 7, device_id: 'nrf-1' };
    assert.equal(normalizeEvent(v1), v1, 'v1 envelope is already the internal shape');
  });

  test('the same event dedupes across envelope versions', async () => {
    const id = eid();
    await insertEvent({ event_type: 'access.granted', event_id: id, device_id: hwId, data: {} });
    await insertEvent(normalizeEvent({
      apiVersion: 'v2', id: `evt_${id}`, type: 'access.granted', deviceId: hwId, data: {},
    }));
    const { rows } = await query(
      `SELECT COUNT(*)::int AS n FROM device_events WHERE simkura_event_id = $1`, [id]);
    assert.equal(rows[0].n, 1, 'v1 delivery and v2 retry of the same event store once');
  });

  test('webhook secret override from platform settings wins over env, and reverts on clear', async () => {
    const settings = require('../services/platform/integrationSettings');
    await settings.init();
    const dbSecret = 'db-override-secret';
    const signWith = (secret, body) => crypto.createHmac('sha256', secret).update(body).digest('hex');
    const post = (body, sig) => request(app).post('/api/webhooks/simkura')
      .set('Content-Type', 'application/json')
      .set('X-Webhook-Signature', sig).send(body);
    try {
      await settings.set('simkura', { webhook_secret: dbSecret });

      const body = JSON.stringify({ event_type: 'device.wake', event_id: eid(), device_id: hwId });
      assert.equal((await post(body, signWith(dbSecret, body))).status, 200, 'DB-override secret verifies');
      assert.equal((await post(body, signWith(SECRET, body))).status, 401, 'env secret no longer verifies while overridden');
    } finally {
      await settings.set('simkura', { webhook_secret: '' }); // clear → revert to env
    }
    const body2 = JSON.stringify({ event_type: 'device.wake', event_id: eid(), device_id: hwId });
    assert.equal((await post(body2, signWith(SECRET, body2))).status, 200, 'env secret works again after clearing the override');
  });

  test('invalid JSON → 400; missing event_type → 400', async () => {
    const bad = 'not-json{';
    const r1 = await request(app).post('/api/webhooks/simkura')
      .set('Content-Type', 'application/json')
      .set('X-Webhook-Signature', sign(bad)).send(bad);
    assert.equal(r1.status, 400);

    const noType = JSON.stringify({ event_id: eid() });
    const r2 = await request(app).post('/api/webhooks/simkura')
      .set('Content-Type', 'application/json')
      .set('X-Webhook-Signature', sign(noType)).send(noType);
    assert.equal(r2.status, 400);
  });

  test('severity: metadata wins, legacy top-level tolerated, junk clamped', () => {
    assert.equal(eventSeverity({ metadata: { severity: 'error' } }), 'error');
    assert.equal(eventSeverity({ severity: 'warning' }), 'warning');
    assert.equal(eventSeverity({ metadata: { severity: 'catastrophic' } }), 'info');
    assert.equal(eventSeverity({}), 'info');
  });

  test('insertEvent dedupes on simkura_event_id', async () => {
    const id = eid();
    const payload = { event_type: 'access.granted', event_id: id, device_id: hwId, data: {} };
    await insertEvent(payload);
    await insertEvent(payload);
    const { rows } = await query(
      `SELECT COUNT(*)::int AS n FROM device_events WHERE simkura_event_id = $1`, [id]);
    assert.equal(rows[0].n, 1);
  });

  test('device.offline flips status without touching last_seen; device.online recovers', async () => {
    await applyEventToDeviceState({ event_type: 'device.wake', device_id: hwId });
    const beforeRow = await deviceRow();
    assert.equal(beforeRow.status, 'online');

    await applyEventToDeviceState({ event_type: 'device.offline', device_id: hwId, data: {} });
    const offlineRow = await deviceRow();
    assert.equal(offlineRow.status, 'offline');
    assert.equal(String(offlineRow.last_seen), String(beforeRow.last_seen), 'last_seen must not move on device.offline');

    await applyEventToDeviceState({ event_type: 'device.online', device_id: hwId, data: {} });
    assert.equal((await deviceRow()).status, 'online');
  });

  test('battery health events update battery_health and battery_percent', async () => {
    await applyEventToDeviceState(
      { event_type: 'health.battery_low', device_id: hwId, data: { batteryLevel: 'low', batteryPct: 18 } });
    let row = await deviceRow();
    assert.equal(row.battery_health, 'low');
    assert.equal(row.battery_percent, 18);

    await applyEventToDeviceState(
      { event_type: 'health.battery_dead', device_id: hwId, data: { batteryLevel: 'dead', batteryPct: 2 } });
    row = await deviceRow();
    assert.equal(row.battery_health, 'dead');
    assert.equal(row.battery_percent, 2);

    await applyEventToDeviceState(
      { event_type: 'health.battery_recovered', device_id: hwId, data: { batteryPct: 96 } });
    row = await deviceRow();
    assert.equal(row.battery_health, 'ok');
    assert.equal(row.battery_percent, 96);
  });

  test('lock.state_changed: override codes set door_override_mode; normal clears it without touching door_state', async () => {
    const modeRow = async () => (await query(
      `SELECT door_state, door_override, door_override_mode FROM devices WHERE device_id = $1`, [hwId])).rows[0];

    // Code 7: admin held it unlocked (override true).
    await applyEventToDeviceState({ event_type: 'lock.state_changed', device_id: hwId,
      data: { lockState: 'unlocked', override: true, trigger: 'command', code: 7 } });
    let row = await modeRow();
    assert.equal(row.door_state, 'unlocked');
    assert.equal(row.door_override, true);
    assert.equal(row.door_override_mode, 'command');

    // Code 9: override cleared — mode back to none, state left for the next shift event.
    await applyEventToDeviceState({ event_type: 'lock.state_changed', device_id: hwId,
      data: { lockState: 'normal', override: false, trigger: 'command', code: 9 } });
    row = await modeRow();
    assert.equal(row.door_state, 'unlocked', 'normal must not rewrite door_state');
    assert.equal(row.door_override, false);
    assert.equal(row.door_override_mode, 'none');

    // Code 5: schedule locked it (override false).
    await applyEventToDeviceState({ event_type: 'lock.state_changed', device_id: hwId,
      data: { lockState: 'locked', override: false, trigger: 'shift', code: 5 } });
    row = await modeRow();
    assert.equal(row.door_state, 'locked');
    assert.equal(row.door_override_mode, 'none');

    // Lockdown without an override field is still an override.
    await applyEventToDeviceState({ event_type: 'lock.state_changed', device_id: hwId,
      data: { lockState: 'lockdown' } });
    row = await modeRow();
    assert.equal(row.door_state, 'lockdown');
    assert.equal(row.door_override_mode, 'command');

    // Legacy numeric state with no override info leaves the mode alone.
    await applyEventToDeviceState({ event_type: 'lock.state_changed', device_id: hwId, data: { state: 0 } });
    row = await modeRow();
    assert.equal(row.door_state, 'locked');
    assert.equal(row.door_override_mode, 'command');

    // Reset for later tests.
    await applyEventToDeviceState({ event_type: 'lock.state_changed', device_id: hwId,
      data: { lockState: 'normal', code: 9 } });
  });

  test('isTest events are stored but never mutate device state', async () => {
    await applyEventToDeviceState({ event_type: 'device.online', device_id: hwId, data: {} });
    await applyEventToDeviceState({ event_type: 'health.battery_recovered', device_id: hwId, data: { batteryPct: 96 } });
    const beforeRow = await deviceRow();

    const id = eid();
    await insertEvent({
      event_type: 'health.battery_dead', event_id: id, device_id: hwId,
      data: { batteryLevel: 'dead', batteryPct: 1 }, isTest: true,
      metadata: { severity: 'error' },
    });

    const { rows } = await query(
      `SELECT severity FROM device_events WHERE simkura_event_id = $1`, [id]);
    assert.equal(rows.length, 1, 'test event is stored');
    assert.equal(rows[0].severity, 'error');

    const afterRow = await deviceRow();
    assert.equal(afterRow.battery_health, beforeRow.battery_health, 'test event must not change battery_health');
    assert.equal(afterRow.battery_percent, beforeRow.battery_percent);
  });

  test('unknown event types store without device mutation', async () => {
    const beforeRow = await deviceRow();
    const id = eid();
    await insertEvent({ event_type: 'firmware.totally_new_thing', event_id: id, device_id: hwId, data: {} });
    const { rows } = await query(
      `SELECT COUNT(*)::int AS n FROM device_events WHERE simkura_event_id = $1`, [id]);
    assert.equal(rows[0].n, 1);
    assert.equal((await deviceRow()).door_state, beforeRow.door_state);
  });

  // ── Command correlation (migration 084 / services/access/commandAck) ──────

  /** First active credential junction on the test device, with its stamps
   *  so the test can put them back. */
  async function pushedJunction() {
    const { rows: [j] } = await query(
      `SELECT dc.id, dc.submitted_at, dc.synced_at, dc.command_ref
         FROM device_credentials dc
         JOIN devices d ON d.id = dc.device_id
        WHERE d.device_id = $1 AND dc.deleted_at IS NULL
        ORDER BY dc.id LIMIT 1`, [hwId]);
    assert.ok(j, 'seed attaches at least one credential to the device');
    return j;
  }
  const stampSubmitted = (id, ref) => query(
    `UPDATE device_credentials
        SET submitted_at = NOW(), synced_at = NULL, command_ref = $2
      WHERE id = $1`, [id, ref]);
  const junctionRow = async (id) => (await query(
    `SELECT submitted_at, synced_at, command_ref FROM device_credentials WHERE id = $1`, [id])).rows[0];
  const restore = (j) => query(
    `UPDATE device_credentials
        SET submitted_at = $2, synced_at = $3, command_ref = $4
      WHERE id = $1`, [j.id, j.submitted_at, j.synced_at, j.command_ref]);

  test('command.sent with a matching commandRef stamps synced_at; command.failed rolls the row back', async () => {
    const j = await pushedJunction();
    try {
      const ref = `cmd_test_${Date.now()}`;
      await stampSubmitted(j.id, ref);

      // A dashboard test event must never confirm a real push.
      await insertEvent({ event_type: 'command.sent', event_id: eid(), device_id: hwId, isTest: true,
        data: { commandRef: ref, operation: 'credentials.add' } });
      assert.equal((await junctionRow(j.id)).synced_at, null, 'isTest must not stamp');

      // Shape B (device-side confirmation) carries no ref — liveness only.
      await insertEvent({ event_type: 'command.sent', event_id: eid(), device_id: hwId,
        data: { code: 1, timestamp: new Date().toISOString() } });
      assert.equal((await junctionRow(j.id)).synced_at, null, 'no ref, no stamp');

      // A ref for some other command leaves this row alone.
      await insertEvent({ event_type: 'command.sent', event_id: eid(), device_id: hwId,
        data: { commandRef: `${ref}_other`, operation: 'credentials.add' } });
      assert.equal((await junctionRow(j.id)).synced_at, null, 'unrelated ref, no stamp');

      // Shape A (queue dispatch) with the matching ref → delivered.
      await insertEvent({ event_type: 'command.sent', event_id: eid(), device_id: hwId,
        data: { commandId: 1234, commandType: 'bwCred', operation: 'credentials.add', commandRef: ref } });
      const sent = await junctionRow(j.id);
      assert.ok(sent.synced_at, 'matching commandRef stamps synced_at');
      assert.equal(sent.command_ref, ref, 'the id is kept for the audit trail');

      // A later failure on a fresh submission → back to "pending add".
      const ref2 = `${ref}_retry`;
      await stampSubmitted(j.id, ref2);
      await insertEvent({ event_type: 'command.failed', event_id: eid(), device_id: hwId,
        data: { commandRef: ref2, operation: 'credentials.add', error: 'Device offline; retries exhausted' } });
      const failed = await junctionRow(j.id);
      assert.equal(failed.submitted_at, null);
      assert.equal(failed.synced_at, null);
      assert.equal(failed.command_ref, null);
    } finally {
      await restore(j);
    }
  });

  test('command.acked confirms the row like command.sent; command.expired rolls it back', async () => {
    const j = await pushedJunction();
    try {
      const ref = `cmd_test_acked_${Date.now()}`;
      await stampSubmitted(j.id, ref);

      // Device confirmed it applied the command → delivered.
      await insertEvent({ event_type: 'command.acked', event_id: eid(), device_id: hwId,
        data: { commandRef: ref, operation: 'credentials.add' } });
      assert.ok((await junctionRow(j.id)).synced_at, 'command.acked stamps synced_at');

      // A command that passed its expiresIn deadline never reached the lock.
      const ref2 = `${ref}_expired`;
      await stampSubmitted(j.id, ref2);
      await insertEvent({ event_type: 'command.expired', event_id: eid(), device_id: hwId,
        data: { commandRef: ref2, operation: 'credentials.add', expiresAt: new Date().toISOString() } });
      const expired = await junctionRow(j.id);
      assert.equal(expired.submitted_at, null);
      assert.equal(expired.synced_at, null);
      assert.equal(expired.command_ref, null);
    } finally {
      await restore(j);
    }
  });

  test('reconcile resolves outstanding command ids against the v2 command records', async () => {
    const { reconcile } = require('../services/access/commandAck');
    const simkuraAdapter = require('../hardware/simkura/adapter');
    const j = await pushedJunction();
    const notFound = () => { throw Object.assign(new Error('not found'), { response: { status: 404 } }); };
    try {
      // Nothing outstanding → no upstream call at all.
      await query(`UPDATE device_credentials SET submitted_at = NULL, synced_at = NULL, command_ref = NULL WHERE id = $1`, [j.id]);
      const idle = await reconcile(hwId, simkuraAdapter, { listCommands: async () => { throw new Error('must not be called'); } });
      assert.deepEqual(idle, { pending: 0, sent: 0, failed: 0 });

      // Record on the first history page as 'sent' → delivered.
      const ref = `cmd_test_${Date.now()}`;
      await stampSubmitted(j.id, ref);
      const r1 = await reconcile(hwId, simkuraAdapter, {
        listCommands: async () => [{ id: 'cmd_someone_else', status: 'sent' }, { id: ref, status: 'sent' }],
        getCommand:   async () => notFound(),
      });
      assert.equal(r1.sent, 1);
      assert.ok((await junctionRow(j.id)).synced_at);

      // Still in flight → left alone.
      await stampSubmitted(j.id, ref);
      const r2 = await reconcile(hwId, simkuraAdapter, { listCommands: async () => [{ id: ref, status: 'queued' }], getCommand: async () => notFound() });
      assert.deepEqual(r2, { pending: 1, sent: 0, failed: 0 });
      assert.equal((await junctionRow(j.id)).synced_at, null);

      // Not on the page, individual lookup says expired → rolled back for re-send.
      const r3 = await reconcile(hwId, simkuraAdapter, {
        listCommands: async () => [],
        getCommand:   async (_hw, id) => ({ id, status: 'expired' }),
      });
      assert.equal(r3.failed, 1);
      assert.equal((await junctionRow(j.id)).submitted_at, null);

      // Unknown upstream (404) → untouched, never re-sent on a guess.
      await stampSubmitted(j.id, ref);
      const r4 = await reconcile(hwId, simkuraAdapter, { listCommands: async () => [], getCommand: async () => notFound() });
      assert.deepEqual(r4, { pending: 1, sent: 0, failed: 0 });
      assert.ok((await junctionRow(j.id)).submitted_at);
    } finally {
      await restore(j);
    }
  });
});
