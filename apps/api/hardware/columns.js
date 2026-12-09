'use strict';

/**
 * Helpers for writing a provider's device facts into the `devices` table.
 *
 * The `devices` columns are the vendor-neutral vocabulary: an adapter's
 * fleet.list() / fleet.get() return `{ device_id, columns }`, where `columns`
 * is a partial `devices` row (status, door_state, battery_percent, the
 * hardware profile, …). Loudin writes those columns; it never sees a
 * vendor's wire format.
 */

/** Columns whose values are JSON — must be stringified for node-postgres
 *  (it would otherwise send a JS array as a Postgres array literal). */
const JSONB_COLUMNS = new Set(['capabilities', 'features', 'supported', 'card_formats']);

/** The provisioning-time facts and capability tiers of a device (migration 085) — what a claim records. */
const PROFILE_COLUMNS = ['manufacturer', 'hardware_version', 'num_doors', 'deployed',
  'capabilities', 'features', 'supported', 'card_formats', 'power_type', 'connectivity_transport'];

/** Value to bind for a column — JSON tiers stringified, everything else as-is. */
function bindValue(col, value) {
  return JSONB_COLUMNS.has(col) && value != null ? JSON.stringify(value) : value;
}

module.exports = { JSONB_COLUMNS, PROFILE_COLUMNS, bindValue };
