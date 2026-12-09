/**
 * Command acknowledgement — closes the loop on the junction sync trail.
 *
 * devicePush stamps submitted_at + command_ref when the provider accepts
 * a credentials.add / shifts.add (202 + queued-command record). This module
 * stamps synced_at when that command actually reaches the device, from two
 * sources:
 *
 *   1. Webhooks — command.sent / command.acked / command.failed /
 *      command.expired carry data.commandRef (the provider's command ref, the same id the accepting call
 *      returned). routes/webhooks.js calls markSent / markFailed. This is
 *      the primary, near-real-time path.
 *   2. Poll fallback — stateSyncWorker calls reconcile() for devices that
 *      still have rows awaiting confirmation, reading the command records
 *      via GET /api/v2/devices/:id/commands[/:id]. Covers deployments with
 *      no registered webhook (sandbox, dev) and any missed delivery.
 *
 * "Sent" means published to the device's command topic; "acked" means the
 * device confirmed it applied the command. Either stamps synced_at (an
 * instance that predates 'acked' only ever reports 'sent'; on one that has
 * it, a record moves sent → acked, so the poll fallback must accept both).
 *
 * Only credential and shift ADDS are tracked per row. Removals are hard-
 * deleted as soon as the remove is accepted (a remove that later fails
 * leaves the record on the lock — a force rebuild reconciles that), and
 * clear / schedule commands have no row of their own.
 */

'use strict';

const { query } = require('../../database/db');

const TABLES = ['device_credentials', 'device_shifts', 'device_holidays'];


function isCommandRef(ref) {
  return typeof ref === 'string' && /^[\w:.-]{1,100}$/.test(ref);
}

/**
 * The command was delivered to the device: stamp synced_at on whichever
 * junction row(s) it queued. A row detached while its add was in flight
 * (deleted_at set) is stamped too — the lock now holds the record, so the
 * pending removal stands. Returns the number of rows stamped.
 */
async function markSent(commandRef) {
  if (!isCommandRef(commandRef)) return 0;
  let stamped = 0;
  for (const table of TABLES) {
    const r = await query(
      `UPDATE ${table}
          SET synced_at = NOW()
        WHERE command_ref = $1
          AND synced_at IS NULL`,
      [commandRef]
    );
    stamped += r.rowCount;
  }
  return stamped;
}

/**
 * The queue gave up on the command (failed / expired / cancelled): the
 * record never reached the lock. Active rows go back to "pending add" so
 * the next push re-sends them; rows detached while the add was in flight
 * are dropped outright — there is nothing on the lock to remove. Returns
 * the number of rows touched.
 */
async function markFailed(commandRef) {
  if (!isCommandRef(commandRef)) return 0;
  let touched = 0;
  for (const table of TABLES) {
    const dropped = await query(
      `DELETE FROM ${table}
        WHERE command_ref = $1
          AND synced_at IS NULL
          AND deleted_at IS NOT NULL`,
      [commandRef]
    );
    const reset = await query(
      `UPDATE ${table}
          SET submitted_at       = NULL,
              synced_at          = NULL,
              command_ref = NULL
        WHERE command_ref = $1
          AND synced_at IS NULL`,
      [commandRef]
    );
    touched += dropped.rowCount + reset.rowCount;
  }
  return touched;
}

/** Command ids this device still has rows waiting on. */
async function pendingRefs(hwId) {
  const { rows } = await query(
    `SELECT dc.command_ref AS ref
       FROM device_credentials dc
       JOIN devices d ON d.id = dc.device_id
      WHERE d.device_id = $1
        AND dc.submitted_at IS NOT NULL
        AND dc.synced_at IS NULL
        AND dc.command_ref IS NOT NULL
     UNION
     SELECT ds.command_ref
       FROM device_shifts ds
       JOIN devices d ON d.id = ds.device_id
      WHERE d.device_id = $1
        AND ds.submitted_at IS NOT NULL
        AND ds.synced_at IS NULL
        AND ds.command_ref IS NOT NULL
     UNION
     SELECT dh.command_ref
       FROM device_holidays dh
       JOIN devices d ON d.id = dh.device_id
      WHERE d.device_id = $1
        AND dh.submitted_at IS NOT NULL
        AND dh.synced_at IS NULL
        AND dh.command_ref IS NOT NULL`,
    [hwId]
  );
  return rows.map((r) => r.ref).filter(isCommandRef);
}

/**
 * Poll fallback: resolve this device's outstanding command ids against
 * Simkura's command records. One history page covers the common case (a
 * push is ≤100 commands and recent); anything older is fetched one at a
 * time, capped per call. Records Simkura doesn't know (404) are left as
 * they are — re-sending on a guess would duplicate records on the lock,
 * which has no upsert.
 *
 * @param {string} hwId      Simkura device id
 * @param {Object} simkura   SimkuraClient (caller checks isAvailable())
 * @returns {Promise<{ pending: number, sent: number, failed: number }>}
 */
async function reconcile(hwId, adapter, ctx) {
  const pending = new Set(await pendingRefs(hwId));
  const result = { pending: pending.size, sent: 0, failed: 0 };
  if (pending.size === 0) return result;
  // Providers whose commands apply immediately have nothing to settle.
  if (typeof adapter.commands?.settle !== 'function') return result;

  const outcomes = await adapter.commands.settle(ctx, hwId, [...pending]);
  for (const [ref, outcome] of outcomes) {
    if (outcome === 'sent') {
      if (await markSent(ref)) result.sent += 1;
    } else if (outcome === 'failed') {
      if (await markFailed(ref)) result.failed += 1;
    }
  }
  return result;
}

module.exports = { markSent, markFailed, reconcile, pendingRefs, isCommandRef };
