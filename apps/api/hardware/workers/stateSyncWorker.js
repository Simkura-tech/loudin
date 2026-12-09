/**
 * Device-state sync worker (every hardware provider).
 *
 * For every live device row, asks the device's provider adapter for its
 * current facts (adapter.fleet.get) and mirrors them into `devices`. The
 * adapter returns a partial `devices` row — status, last_seen, door_state,
 * battery_percent, firmware_version, the hardware profile, … (see
 * hardware/columns.js); fields it doesn't know are left alone so an UPDATE
 * never nulls out data we already have. last_seen is never moved backwards
 * (an event may have bumped it more recently).
 *
 * How a provider's wire format becomes those columns is the adapter's job —
 * for Simkura, hardware/simkura/deviceState.js (which documents the field
 * by field mapping from the v2 device resource).
 *
 * This complements the event feed / webhooks, which are event-driven and only
 * carry door/power/liveness. The poll is what keeps battery + firmware fresh
 * and is the only path that can mark a device OFFLINE — events by definition
 * only arrive from devices that are up.
 *
 * Each refresh also reconciles pushed-but-unconfirmed junction rows against
 * the provider's command records (services/access/commandAck) — the fallback
 * for confirming events that never arrived.
 *
 * Devices the credential can't see (another account's, or deleted upstream)
 * answer 403/404 — skipped quietly, everything else is logged.
 *
 * Inline in the api process, like the discovery worker. If the api is ever
 * HA'd, gate behind leader election.
 *
 * Env knobs:
 *   SIMKURA_STATE_SYNC_ENABLED       'false' to disable (default: enabled)
 *   SIMKURA_STATE_SYNC_INTERVAL_MS   how often to run (default: 10 min)
 */

const { bindValue } = require('../columns');
const credentials = require('../../services/tenancy/providerCredentials');
const { query } = require('../../database/db');
const events = require('../../integrations/events');
const commandAck = require('../../services/access/commandAck');

const INTERVAL_MS    = parseInt(process.env.SIMKURA_STATE_SYNC_INTERVAL_MS, 10) || 10 * 60 * 1000;
const ENABLED        = process.env.SIMKURA_STATE_SYNC_ENABLED !== 'false';
const START_DELAY_MS = 25_000; // after discovery's first tick so new devices get state on boot

// device.offline_extended fires when a claimed device hasn't been seen for
// this many hours (once per offline episode — see sweepOfflineAlerts).
const OFFLINE_ALERT_HOURS = parseInt(process.env.SIMKURA_OFFLINE_ALERT_HOURS, 10) || 48;

let timer = null;
let running = false;
let lastLoggedError = null;

/**
 * Fetch one device's state from its hardware provider and mirror it onto its
 * row. Returns 'updated', 'skipped' (403/404 or nothing usable in the
 * payload), or throws on other upstream errors.
 */
async function refreshDevice(hwId, adapter, ctx) {
  let facts;
  try {
    facts = await adapter.fleet.get(ctx, hwId);
  } catch (err) {
    const status = err.status ?? err.response?.status;
    if (status === 403 || status === 404) return 'skipped';
    throw err;
  }

  const fields = { ...(facts?.columns ?? {}) };
  if (Object.keys(fields).length === 0) return 'skipped';

  // Freshness stamp for the mirrored state columns (webhooks bump
  // last_seen, but only this poll moves the richer state fields).
  const sets = ['state_synced_at = NOW()'];
  const params = [hwId];
  for (const [col, value] of Object.entries(fields)) {
    if (col === 'last_seen') {
      // Webhook events also bump last_seen — never move it backwards.
      params.push(value);
      sets.push(`last_seen = GREATEST(COALESCE(last_seen, 'epoch'::timestamptz), $${params.length})`);
    } else {
      params.push(bindValue(col, value));
      sets.push(`${col} = $${params.length}`);
    }
  }

  await query(
    `UPDATE devices
        SET ${sets.join(', ')}, updated_at = NOW()
      WHERE device_id = $1 AND deleted_at IS NULL`,
    params
  );

  // Close the loop on pushes still awaiting delivery confirmation. The
  // command.sent webhook (data.commandRef) is the primary path; this covers
  // deployments without a registered webhook and any missed delivery. Only
  // costs a request when something is actually outstanding.
  try {
    const ack = await commandAck.reconcile(hwId, adapter, ctx);
    if (ack.sent > 0 || ack.failed > 0) {
      console.log(`[state-sync] ${hwId}: reconciled ${ack.sent} sent, ${ack.failed} failed command(s)`);
    }
  } catch (err) {
    console.warn('[state-sync] command reconcile failed for', hwId, '—', err.message);
  }

  return 'updated';
}

/**
 * Emit device.offline_extended for claimed devices whose last_seen has gone
 * stale past OFFLINE_ALERT_HOURS — once per offline episode, tracked by
 * devices.offline_alerted_at (migration 073):
 *
 *   clear pass — a device seen again within the threshold gets its stamp
 *                cleared, so its NEXT offline episode alerts afresh
 *   alert pass — stale + unstamped devices are stamped and emitted, both in
 *                one UPDATE so concurrent runs can't double-fire
 *
 * Never-seen devices (last_seen NULL) don't alert — they were never online
 * to go offline. Runs even when Simkura is unconfigured: last_seen is also
 * maintained by the webhook receiver.
 */
async function sweepOfflineAlerts() {
  await query(
    `UPDATE devices
        SET offline_alerted_at = NULL
      WHERE offline_alerted_at IS NOT NULL
        AND last_seen >= NOW() - make_interval(hours => $1)`,
    [OFFLINE_ALERT_HOURS]
  );

  const { rows } = await query(
    `UPDATE devices d
        SET offline_alerted_at = NOW()
       FROM companies c
      WHERE c.id = d.company_id
        AND d.deleted_at IS NULL
        AND d.offline_alerted_at IS NULL
        AND d.last_seen IS NOT NULL
        AND d.last_seen < NOW() - make_interval(hours => $1)
      RETURNING d.device_id, d.last_seen, d.company_id,
                c.company_type`,
    [OFFLINE_ALERT_HOURS]
  );

  for (const r of rows) {
    void events.emit('device.offline_extended', {
      company:  { id: r.company_id, type: r.company_type },
      device: {
        device_id:     r.device_id,
        last_seen:     r.last_seen instanceof Date ? r.last_seen.toISOString() : r.last_seen,
        offline_hours: OFFLINE_ALERT_HOURS,
      },
    });
  }
  return rows.length;
}

/**
 * One sync cycle over every live device row (claimed and unclaimed — the
 * platform fleet view shows both). Sequential on purpose: fleet sizes are
 * small and Simkura's retry/backoff lives in the client. The offline-alert
 * sweep runs afterwards either way — it's DB-only.
 */
async function tick() {
  if (running) return { fetched: 0, updated: 0, skipped: 0, busy: true };
  running = true;
  try {
    let fetched = 0;
    let updated = 0;
    let skipped = 0;

    {
      // Each device is read through its provider, with its owner's
      // credential; unclaimed devices use the provider's platform fallback
      // (which may not be configured → skipped).
      const { rows } = await query(
        `SELECT device_id, company_id, provider FROM devices WHERE deleted_at IS NULL ORDER BY id`
      );
      fetched = rows.length;
      for (const row of rows) {
        const hwId = row.device_id;
        try {
          const { adapter, ctx } = await credentials.forDevice(row);
          const verdict = await refreshDevice(hwId, adapter, ctx);
          if (verdict === 'updated') updated += 1;
          else                       skipped += 1;
        } catch (err) {
          if (err.code !== 'COMPANY_KEY_REQUIRED' && err.code !== 'PROVIDER_NOT_CONFIGURED') {
            console.error('[state-sync] refresh failed for', hwId, '—', err.message);
          }
          skipped += 1;
        }
      }
    }

    let offlineAlerts = 0;
    try {
      offlineAlerts = await sweepOfflineAlerts();
    } catch (err) {
      console.error('[state-sync] offline sweep failed:', err.message);
    }

    lastLoggedError = null;
    if (process.env.NODE_ENV !== 'production' || updated > 0 || offlineAlerts > 0) {
      console.log(`[state-sync] ${fetched} devices · ${updated} updated · ${skipped} skipped · ${offlineAlerts} offline alert(s)`);
    }
    return { fetched, updated, skipped, offline_alerts: offlineAlerts };
  } catch (err) {
    const msg = err.message || String(err);
    if (msg !== lastLoggedError) {
      console.error('[state-sync] cycle failed:', msg);
      lastLoggedError = msg;
    }
    throw err;
  } finally {
    running = false;
  }
}

function scheduleNext(delay = INTERVAL_MS) {
  if (!ENABLED) return;
  timer = setTimeout(() => {
    tick().catch(() => { /* logged inside tick */ }).finally(() => scheduleNext());
  }, delay);
}

function start() {
  if (!ENABLED) {
    console.log('[state-sync] disabled via SIMKURA_STATE_SYNC_ENABLED=false');
    return;
  }
  if (timer) return;
  const mins = Math.round(INTERVAL_MS / 60_000 * 10) / 10;
  console.log(`[state-sync] starting — every ${mins}m, first tick in ${START_DELAY_MS / 1000}s`);
  scheduleNext(START_DELAY_MS);
}

function stop() {
  if (timer) { clearTimeout(timer); timer = null; }
}

module.exports = { start, stop, tick, refreshDevice, sweepOfflineAlerts };
