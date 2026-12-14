'use strict';

/**
 * Simkura v2 device resource → `devices` columns.
 *
 * This is the Simkura adapter's half of "state sync": it turns Simkura's wire
 * format into the vendor-neutral column vocabulary Loudin stores (see
 * hardware/columns.js). Nothing outside hardware/simkura/ should parse a
 * Simkura resource.
 */

const { normalizeStatus } = require('./simkuraClient');
const { profileFromResource } = require('./hardwareProfile');

const STATUSES        = new Set(['online', 'offline']);
const DOOR_STATES     = new Set(['locked', 'unlocked', 'lockdown']);
const DOOR_POSITIONS  = new Set(['open', 'closed']);
const READER_PROTOCOLS    = new Set(['osdp', 'wiegand']);
const READER_CONNECTIONS  = new Set(['secure', 'insecure']);
const READER_TECHNOLOGIES = new Set(['prox', 'smartcard', 'nfc', 'ble', 'multi']);
const POWER_MODES     = new Set(['active', 'sleep', 'deep_sleep']);
const BATTERY_HEALTHS = new Set(['ok', 'low', 'dead']);
const BATTERY_CHEMISTRIES = new Set(['alkaline', 'lithium', 'li-ion']);

/**
 * Map a v2 device resource onto the `devices` columns we mirror. Fields the
 * payload doesn't carry (or carries with an unusable value) are omitted so
 * the UPDATE never nulls out data we already have. Capability blocks are
 * only present when the device declares the capability — optional chaining
 * handles their absence.
 */
function fieldsFromState(resource) {
  // Hardware profile first: board facts and capability tiers are valid
  // whether or not the device has ever checked in.
  const out = profileFromResource(resource);

  // awake / asleep / (older) online → 'online'; 'unknown' is not mirrored.
  const status = normalizeStatus(resource?.meta?.status);
  if (STATUSES.has(status)) out.status = status;

  // A device that has never checked in (lastSeen null) has nothing measured
  // yet — mirroring its defaults would show a factory-new lock as "0%
  // battery". Status and profile (above) are still meaningful; skip the rest.
  const lastSeen = resource?.meta?.lastSeen ? new Date(resource.meta.lastSeen) : null;
  if (!lastSeen || Number.isNaN(lastSeen.getTime())) return out;

  // Single-door mirror: door 1 only (see header note on multi-door).
  const door = Array.isArray(resource?.doors) ? resource.doors[0] : null;

  const doorState = door?.lock?.state;
  if (DOOR_STATES.has(doorState)) out.door_state = doorState;

  // Position is null unless the board senses it; an explicit null clears a
  // value a previous firmware might have reported.
  const position = door?.lock?.position;
  if (DOOR_POSITIONS.has(position)) out.door_position = position;
  else if (position === null)       out.door_position = null;

  // Reader facts: protocol/connection are reported, technology is the value
  // an installer recorded via lock.configure. Nulls are meaningful (wiegand
  // has no secure channel; technology may simply never have been set).
  if (door && typeof door === 'object' && 'reader' in door) {
    const reader = door.reader ?? {};
    out.reader_protocol   = READER_PROTOCOLS.has(reader.protocol)     ? reader.protocol   : null;
    out.reader_connection = READER_CONNECTIONS.has(reader.connection) ? reader.connection : null;
    out.reader_technology = READER_TECHNOLOGIES.has(reader.technology) ? reader.technology : null;
  }

  // Override: 0 = schedule-controlled, 1 = command override, 2 = holiday.
  // door_override_mode keeps the distinction (migration 089); the boolean
  // stays in step for older readers.
  const override = door?.lock?.override;
  if (override === 0 || override === 1 || override === 2) {
    out.door_override      = override !== 0;
    out.door_override_mode = override === 0 ? 'none' : override === 1 ? 'command' : 'holiday';
  } else if (typeof override === 'boolean') {
    out.door_override      = override;
    out.door_override_mode = override ? 'command' : 'none';
  }

  const latch = Number(door?.latchInterval);
  if (Number.isInteger(latch) && latch >= 1 && latch <= 255) out.latch_interval_s = latch;

  // Record counts as reported BY the firmware — the device-side truth the
  // sync UI can hold up against our junction tables. Door-scoped in v2 (on
  // single-door hardware the device-wide store is reported as door 1's).
  const countCols = {
    fw_credential_count: door?.counts?.credentials,
    fw_shift_count:      door?.counts?.shifts,
    fw_holiday_count:    door?.counts?.holidays,
  };
  for (const [col, raw] of Object.entries(countCols)) {
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 0) out[col] = n;
  }

  const powerMode = resource?.power?.state;
  if (POWER_MODES.has(powerMode)) out.power_mode = powerMode;

  // batteryPct is null for plug-in devices — leave the column untouched then.
  const pct = Number(resource?.power?.batteryPct);
  if (resource?.power?.batteryPct != null && Number.isFinite(pct)) {
    out.battery_percent = Math.max(0, Math.min(100, Math.round(pct)));
  }

  if (BATTERY_HEALTHS.has(resource?.power?.batteryHealth)) {
    out.battery_health = resource.power.batteryHealth;
  }

  if (BATTERY_CHEMISTRIES.has(resource?.power?.batteryChemistry)) {
    out.battery_chemistry = resource.power.batteryChemistry;
  }

  if (typeof resource?.device?.firmware === 'string' && resource.device.firmware.trim()) {
    out.firmware_version = resource.device.firmware.trim();
  }

  // Connectivity: carrier/signal are cellular-only and nullable. A named
  // carrier makes signal meaningful (even 0); otherwise store NULLs rather
  // than pretending we measured no signal. Signal is RSRP dBm, raw.
  const carrier = typeof resource?.connectivity?.carrier === 'string'
    ? resource.connectivity.carrier.trim()
    : '';
  const signal = Number(resource?.connectivity?.signal);
  out.carrier = carrier || null;
  out.signal_strength = carrier && Number.isFinite(signal) ? Math.round(signal) : null;

  out.last_seen = lastSeen;

  return out;
}

module.exports = { fieldsFromState };
