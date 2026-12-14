/**
 * Device push orchestrator — vendor-neutral.
 *
 * “Update device” walks the per-device junction tables (device_credentials,
 * device_shifts, device_holidays) and brings the hardware into line with our
 * DB. This file owns WHAT to send and the bookkeeping around it; the
 * hardware provider adapter (hardware/provider.js → `access`) owns HOW —
 * every vendor call, wire format and firmware quirk lives there.
 *
 * Two modes:
 *
 * DELTA (default) — send exactly the pending changes:
 *   1. remove detached credentials (the junction row is hard-deleted once
 *      the removal is accepted)
 *   2. add credentials not yet submitted
 *   3. if any shift changed → replace the device's shift table wholesale
 *   4. if any holiday changed → replace the device's holiday table wholesale
 *
 * REBUILD (force:true) — wipe the credentials and re-push the full active
 * state: clear credentials → add all → replace shifts → replace holidays.
 *
 * Stamping model (see migrations 058 + 084 + 096):
 *   * applied_at     set when the junction row was created/updated
 *   * submitted_at   STAMPED HERE when the provider accepts the call,
 *                    together with command_ref — the provider's id for an
 *                    ASYNC command, if it returned one
 *   * synced_at      stamped by services/access/commandAck once the command
 *                    is confirmed (an event carrying that ref, or the state-
 *                    sync reconcile). A failed / expired command clears
 *                    submitted_at so the next push re-sends the row. An
 *                    accepted call with NO ref (an always-on panel that
 *                    applies immediately) stamps synced_at at submit time.
 *
 * No transaction: each provider call is an independent round trip and
 * cannot be rolled back. On failure we stop the sequence, keep whatever
 * stamps/deletes the completed steps earned, and return a partial-success
 * report. The next pushAll call picks up from there.
 */

const { query } = require('../../database/db');

/** Resolve the device row or return the error result the caller should relay. */
async function loadDevice(deviceId) {
  const { rows } = await query(
    `SELECT id, device_id, deleted_at
       FROM devices
      WHERE id = $1`,
    [deviceId]
  );
  const device = rows[0];
  if (!device) {
    return { error: { ok: false, hwId: null, sequence: [], error: 'Device not found' } };
  }
  if (device.deleted_at) {
    return { error: { ok: false, hwId: device.device_id, sequence: [], error: 'Device is deactivated' } };
  }
  return { device };
}

/** Append an adapter result's steps to the report the UI shows. */
function record(sequence, r) {
  for (const step of r.steps ?? []) sequence.push(step);
  return r;
}

const ACTIVE_SHIFTS_SQL = `
  SELECT ds.id AS junction_id,
         s.id, s.shift_name, s.start_time, s.end_time, s.days_of_week
    FROM device_shifts ds
    JOIN shifts s ON s.id = ds.shift_id
   WHERE ds.device_id = $1
     AND ds.deleted_at IS NULL
     AND s.deleted_at IS NULL
   ORDER BY s.id`;

const ACTIVE_HOLIDAYS_SQL = `
  SELECT dh.id AS junction_id,
         h.id, h.holiday_name, h.start_datetime, h.end_datetime, h.access_mode
    FROM device_holidays dh
    JOIN holidays h ON h.id = dh.holiday_id
   WHERE dh.device_id = $1
     AND dh.deleted_at IS NULL
     AND h.deleted_at IS NULL
     AND h.status = 'active'
   ORDER BY h.start_datetime, h.id`;

// Pending adds / removes on a junction — the sync-summary predicate.
const PENDING_COUNTS_SQL = (table) => `
  SELECT
    COUNT(*) FILTER (WHERE deleted_at IS NULL
                       AND submitted_at IS NULL
                       AND (synced_at IS NULL OR synced_at < applied_at))::int AS adds,
    COUNT(*) FILTER (WHERE deleted_at IS NOT NULL)::int AS removes
    FROM ${table}
   WHERE device_id = $1`;

/**
 * Stamp accepted adds: submitted_at now, plus the command id that the
 * webhook / reconcile path later matches to stamp synced_at. `entries` is
 * [{ junctionId, commandId }]; a null commandId (no record in the 202) has
 * nothing to correlate, so synced_at is stamped immediately as before.
 */
async function stampRows(table, entries) {
  if (entries.length === 0) return;
  await query(
    `UPDATE ${table} AS t
        SET submitted_at       = NOW(),
            command_ref = v.command_id,
            synced_at          = CASE WHEN v.command_id IS NULL THEN NOW() ELSE NULL END
       FROM unnest($1::int[], $2::text[]) AS v(id, command_id)
      WHERE t.id = v.id`,
    [entries.map((e) => e.junctionId), entries.map((e) => e.commandId ?? null)]
  );
}

/**
 * Stamp the provider's accepted adds. `submitted` is
 * [{ junctionId, commandRef? }] from the adapter.
 */
function stampSubmitted(table, submitted) {
  return stampRows(table, submitted.map((e) => ({ junctionId: e.junctionId, commandId: e.commandRef ?? null })));
}

/** Wholesale holiday replacement. Returns the failure detail or null. */
async function pushHolidays({ adapter, ctx, deviceId, hwId, holidays, sequence }) {
  const r = record(sequence, await adapter.access.replaceHolidays(ctx, hwId, holidays));
  // The clear removed the soft-deleted holidays from the device — settle
  // their bookkeeping even if a re-add then fails.
  if (r.cleared) {
    await query(`DELETE FROM device_holidays WHERE device_id = $1 AND deleted_at IS NOT NULL`, [deviceId]);
  }
  await stampSubmitted('device_holidays', r.submitted);
  return r.failure;
}

/** Wholesale shift replacement. Returns the failure detail or null. */
async function pushShifts({ adapter, ctx, deviceId, hwId, shifts, sequence }) {
  const r = record(sequence, await adapter.access.replaceShifts(ctx, hwId, shifts));
  if (r.cleared) {
    await query(`DELETE FROM device_shifts WHERE device_id = $1 AND deleted_at IS NOT NULL`, [deviceId]);
  }
  await stampSubmitted('device_shifts', r.submitted);
  return r.failure;
}

/**
 * Push the device's pending credential, shift and holiday changes.
 *
 * @param {Object} args
 * @param {number} args.deviceId  — our `devices.id`
 * @param {Object} args.adapter   — the device's hardware provider
 * @param {*}      args.ctx       — the connection for the device's account (providerCredentials.forDevice)
 * @param {boolean} [args.force]  — full rebuild instead of a delta, and skip
 *   the in-flight pre-flight check ("device is stuck, push anyway")
 * @returns {Promise<{
 *   ok: boolean, hwId: string, mode: 'delta'|'rebuild',
 *   sequence: Array<{ command: string, status: 'ok'|'failed'|'skipped', command_id?: string, detail?: string }>,
 *   noop?: boolean, blocked?: boolean, queued?: number, error?: string,
 * }>}
 */
async function pushAll({ deviceId, adapter, ctx, force = false }) {
  const resolved = await loadDevice(deviceId);
  if (resolved.error) return resolved.error;
  const hwId = resolved.device.device_id;
  const sequence = [];
  const mode = force ? 'rebuild' : 'delta';

  if (!force && typeof adapter.access.inFlight === 'function') {
    // Data-record commands stack on some providers' queues, so a push while
    // an earlier one is still undelivered would double-queue it.
    const inFlight = await adapter.access.inFlight(ctx, hwId);
    if (inFlight > 0) {
      return {
        ok: false,
        blocked: true,
        hwId,
        mode,
        sequence,
        queued: inFlight,
        error:
          `A previous update (${inFlight} command${inFlight === 1 ? '' : 's'}) ` +
          'is still queued on the device. It will apply when the device next wakes — ' +
          'try again after it syncs.',
      };
    }
  }

  const args = { deviceId, hwId, sequence, adapter, ctx };
  return force ? rebuild(args) : delta(args);
}

// ── Delta mode ────────────────────────────────────────────────────────────────

async function delta({ deviceId, hwId, sequence, adapter, ctx }) {
  const fail = (error) => ({ ok: false, hwId, mode: 'delta', sequence, error });

  // "Pending add" mirrors the sync-summary predicate in
  // controllers/access/devices.js get() — keep the two in lockstep so a
  // push always drives the banner counts to zero.
  const [
    { rows: credAdds }, { rows: credRemovals },
    { rows: activeShifts }, { rows: [shiftPending] },
    { rows: activeHolidays }, { rows: [holidayPending] },
  ] =
    await Promise.all([
      query(
        `SELECT dc.id AS junction_id,
                c.id, c.credential_type, c.credential_value,
                c.card_number, c.facility_code
           FROM device_credentials dc
           JOIN credentials c ON c.id = dc.credential_id
          WHERE dc.device_id = $1
            AND dc.deleted_at IS NULL
            AND c.deleted_at IS NULL
            AND dc.submitted_at IS NULL
            AND (dc.synced_at IS NULL OR dc.synced_at < dc.applied_at)
          ORDER BY c.id`,
        [deviceId]
      ),
      // LEFT JOIN: the credential row itself may have been deleted after the
      // detach — we still need its data to tell the device what to remove.
      query(
        `SELECT dc.id AS junction_id,
                c.id, c.credential_type, c.credential_value,
                c.card_number, c.facility_code
           FROM device_credentials dc
           LEFT JOIN credentials c ON c.id = dc.credential_id
          WHERE dc.device_id = $1
            AND dc.deleted_at IS NOT NULL
          ORDER BY dc.id`,
        [deviceId]
      ),
      query(ACTIVE_SHIFTS_SQL, [deviceId]),
      query(PENDING_COUNTS_SQL('device_shifts'), [deviceId]),
      query(ACTIVE_HOLIDAYS_SQL, [deviceId]),
      query(PENDING_COUNTS_SQL('device_holidays'), [deviceId]),
    ]);

  const shiftsDirty   = shiftPending.adds > 0 || shiftPending.removes > 0;
  const holidaysDirty = holidayPending.adds > 0 || holidayPending.removes > 0;
  if (credAdds.length === 0 && credRemovals.length === 0 && !shiftsDirty && !holidaysDirty) {
    return { ok: true, hwId, mode: 'delta', sequence, noop: true };
  }

  // 1. Remove detached credentials first — frees table slots before we add.
  // Each row is hard-deleted once its removal is accepted (the deletes are
  // batched below but survive a mid-sequence failure).
  const removedJunctions = [];
  let removeFailure = null;
  for (const c of credRemovals) {
    const r = record(sequence, await adapter.access.removeCredential(ctx, hwId, c));
    if (!r.ok) { removeFailure = r.detail ?? 'remove failed'; break; }
    removedJunctions.push(c.junction_id); // includes skipped (unmappable) rows: nothing to remove
  }
  if (removedJunctions.length > 0) {
    await query(`DELETE FROM device_credentials WHERE id = ANY($1::int[])`, [removedJunctions]);
  }
  if (removeFailure) return fail(removeFailure);

  // 2. Push new credentials. Stamp incrementally-collected successes even on
  // a mid-sequence failure — re-sending an already-accepted add could
  // duplicate the record on the device.
  const submittedCreds = [];
  let addFailure = null;
  for (const c of credAdds) {
    const r = record(sequence, await adapter.access.addCredential(ctx, hwId, c));
    if (!r.ok) { addFailure = r.detail ?? 'add failed'; break; }
    if (!r.skipped) submittedCreds.push({ junctionId: c.junction_id, commandRef: r.commandRef });
  }
  await stampSubmitted('device_credentials', submittedCreds);
  if (addFailure) return fail(addFailure);

  // 3. Shifts and 4. holidays are replaced wholesale when anything changed.
  if (shiftsDirty) {
    const failure = await pushShifts({ adapter, ctx, deviceId, hwId, shifts: activeShifts, sequence });
    if (failure) return fail(failure);
  }
  if (holidaysDirty) {
    const failure = await pushHolidays({ adapter, ctx, deviceId, hwId, holidays: activeHolidays, sequence });
    if (failure) return fail(failure);
  }

  return { ok: true, hwId, mode: 'delta', sequence };
}

// ── Rebuild mode (force) ──────────────────────────────────────────────────────

async function rebuild({ deviceId, hwId, sequence, adapter, ctx }) {
  const fail = (error) => ({ ok: false, hwId, mode: 'rebuild', sequence, error });

  const [{ rows: creds }, { rows: shifts }, { rows: holidays }] = await Promise.all([
    query(
      `SELECT dc.id AS junction_id,
              c.id, c.credential_type, c.credential_value,
              c.card_number, c.facility_code
         FROM device_credentials dc
         JOIN credentials c ON c.id = dc.credential_id
        WHERE dc.device_id = $1
          AND dc.deleted_at IS NULL
          AND c.deleted_at IS NULL
        ORDER BY c.id`,
      [deviceId]
    ),
    query(ACTIVE_SHIFTS_SQL, [deviceId]),
    query(ACTIVE_HOLIDAYS_SQL, [deviceId]),
  ]);

  // 1. Wipe the device's credentials. That also removed anything pending
  // removal, so settle that bookkeeping before the re-adds (which may fail).
  const cleared = record(sequence, await adapter.access.clearCredentials(ctx, hwId));
  if (!cleared.ok) return fail(cleared.detail ?? 'clear failed');
  await query(`DELETE FROM device_credentials WHERE device_id = $1 AND deleted_at IS NOT NULL`, [deviceId]);

  // 2. Push each active credential. Unmappable rows are skipped but keep
  // going — they surface in the report.
  const submittedCreds = [];
  let credFailure = null;
  for (const c of creds) {
    const r = record(sequence, await adapter.access.addCredential(ctx, hwId, c));
    if (!r.ok) { credFailure = r.detail ?? 'add failed'; break; }
    if (!r.skipped) submittedCreds.push({ junctionId: c.junction_id, commandRef: r.commandRef });
  }
  await stampSubmitted('device_credentials', submittedCreds);
  if (credFailure) return fail(credFailure);

  // 3. Shifts, 4. holidays — wholesale.
  const shiftFailure = await pushShifts({ adapter, ctx, deviceId, hwId, shifts, sequence });
  if (shiftFailure) return fail(shiftFailure);
  const holidayFailure = await pushHolidays({ adapter, ctx, deviceId, hwId, holidays, sequence });
  if (holidayFailure) return fail(holidayFailure);

  return { ok: true, hwId, mode: 'rebuild', sequence };
}

// ── Clear ─────────────────────────────────────────────────────────────────────

/**
 * Wipe the device and drop its assignments: clear credentials, shifts and
 * holidays on the hardware, then remove the corresponding junction rows (and
 * soft-delete the underlying shifts/holidays — they're 1:1 with the device).
 * The device itself stays claimed by its company.
 *
 * DB cleanup happens per-step, right after the matching clear is accepted,
 * so a mid-sequence failure never claims more was removed than the device
 * actually dropped. Success is externally verifiable: the device reports
 * fw_credential_count / fw_shift_count / fw_holiday_count of 0 on its next
 * check-in.
 */
async function clearAll({ deviceId, adapter, ctx }) {
  const resolved = await loadDevice(deviceId);
  if (resolved.error) return resolved.error;
  const hwId = resolved.device.device_id;
  const sequence = [];
  const fail = (error) => ({ ok: false, hwId, sequence, error });

  const r1 = record(sequence, await adapter.access.clearCredentials(ctx, hwId));
  if (!r1.ok) return fail(r1.detail ?? 'clear failed');
  await query(`DELETE FROM device_credentials WHERE device_id = $1`, [deviceId]);

  const r2 = record(sequence, await adapter.access.replaceShifts(ctx, hwId, []));
  if (!r2.cleared) return fail(r2.failure ?? 'clear failed');
  await query(
    `UPDATE shifts
        SET deleted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
      WHERE deleted_at IS NULL
        AND id IN (SELECT shift_id FROM device_shifts WHERE device_id = $1)`,
    [deviceId]
  );
  await query(`DELETE FROM device_shifts WHERE device_id = $1`, [deviceId]);

  const r3 = record(sequence, await adapter.access.replaceHolidays(ctx, hwId, []));
  if (!r3.cleared) return fail(r3.failure ?? 'clear failed');
  await query(
    `UPDATE holidays
        SET deleted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
      WHERE deleted_at IS NULL
        AND id IN (SELECT holiday_id FROM device_holidays WHERE device_id = $1)`,
    [deviceId]
  );
  await query(`DELETE FROM device_holidays WHERE device_id = $1`, [deviceId]);

  return { ok: true, hwId, sequence };
}

module.exports = { pushAll, clearAll };
// Re-exported for the existing unit tests; the mapping itself lives in the
// Simkura adapter (hardware/simkura/accessMapping.js).
module.exports._internal = require('../../hardware/simkura/accessMapping');
