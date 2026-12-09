'use strict';

/**
 * Loudin access rows → Simkura v2 command bodies.
 *
 * Credentials, shifts and holidays are stored vendor-neutrally; these
 * functions are the Simkura adapter's translation to its wire vocabulary
 * (card-format enum, 1–255 firmware slots, day names, holiday behaviours).
 */

const DOOR = 1; // Loudin models devices as single-door — every command targets door 1.

// Translate our credentials.credential_type ('pin' | 'HID' | 'mifare') into
// the v2 card-format enum (v2 2.0.0 vocabulary: pin | 26-bit | mifare-1k |
// hid-34 | hid-37). Our 'HID' rows map to hid-34 — the format the old
// firmware mislabeled "32-bit" (upstream dropped the hid-32 slug for that
// reason). Refine here when finer-grained formats are surfaced; a device's
// accepted formats are published read-only as its v2 `cardFormats`.
function mapCredentialType(ourType) {
  switch (ourType) {
    case 'pin':    return 'pin';
    case 'HID':    return 'hid-34';
    case 'mifare': return 'mifare-1k';
    default:       return null;
  }
}

// Build the credentials.add body for one credential row. Returns null if
// the row can't be mapped (missing required fields, unknown type) — caller
// should skip those.
function credentialAddBody(cred) {
  const type = mapCredentialType(cred.credential_type);
  if (!type) return null;

  const base = { type, class: 'master' }; // master-only per memory note above

  if (type === 'pin') {
    const pin = parseInt(cred.credential_value, 10);
    if (!Number.isFinite(pin)) return null;
    return { ...base, pinCode: pin };
  }

  const cardNumber = parseInt(cred.card_number, 10);
  if (!Number.isFinite(cardNumber)) return null;
  const facilityCode = cred.facility_code != null
    ? parseInt(cred.facility_code, 10) || 0
    : 0;
  return { ...base, cardNumber, facilityCode };
}

// Arguments for credentials.remove: the path id is the card number, or the
// PIN code itself with ?type=pin (per the v2 spec). Returns null for
// unmappable rows.
function credentialRemoveArgs(cred) {
  if (cred.credential_type === 'pin') {
    const pin = parseInt(cred.credential_value, 10);
    if (!Number.isFinite(pin)) return null;
    return { credentialId: pin, opts: { type: 'pin' } };
  }
  const cardNumber = parseInt(cred.card_number, 10);
  if (!Number.isFinite(cardNumber)) return null;
  const facilityCode = cred.facility_code != null
    ? parseInt(cred.facility_code, 10) || 0
    : 0;
  return { credentialId: cardNumber, opts: { facilityCode } };
}

// days_of_week is JSONB 0–6 with 0=Sunday; v2 wants full lowercase day names.
const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/** 'H:M:S'-ish → strict 'HH:MM:SS' (v2 validates the pattern). */
function hhmmss(t) {
  const [h = 0, m = 0, s = 0] = String(t).split(':').map((n) => parseInt(n, 10) || 0);
  return [h, m, s].map((n) => String(n).padStart(2, '0')).join(':');
}

// Build the shifts.add body. `slot` is the 1-based firmware slot assigned
// for this push (NOT the DB id — see header).
function shiftAddBody(shift, slot) {
  let days = shift.days_of_week;
  if (typeof days === 'string') {
    try { days = JSON.parse(days); } catch { days = []; }
  }
  return {
    shiftId: slot,
    start:   hhmmss(shift.start_time),
    end:     hhmmss(shift.end_time),
    days:    Array.isArray(days) ? days.map((d) => DAY_NAMES[d]).filter(Boolean) : [],
    type:    'normal',
  };
}

// holidays.access_mode → v2 holidays.add `behavior`. Null = unmappable.
const HOLIDAY_BEHAVIOR = { open: 'unlocked', locked: 'locked', lockdown: 'lockdown' };

function toIso(v) {
  if (v instanceof Date) return v.toISOString();
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

// Build the holidays.add body. `slot` is the 1-based firmware slot (1–255).
// Returns null for rows that can't be mapped — caller skips them.
function holidayAddBody(holiday, slot) {
  const behavior = HOLIDAY_BEHAVIOR[holiday.access_mode] ?? null;
  const start = toIso(holiday.start_datetime);
  const end   = toIso(holiday.end_datetime);
  if (!behavior || !start || !end) return null;
  return { holidayId: slot, start, end, behavior };
}

// Operations that make up a rebuild. Any of these queued/sending on the
// device means a previous push hasn't reached it yet — data records stack,
// so pushing again would double-queue the rebuild.
const REBUILD_OPERATIONS = new Set([
  'credentials.add', 'credentials.remove', 'credentials.clear',
  'shifts.add', 'shifts.clear',
  'holidays.add', 'holidays.clear',
  'schedule.set', 'schedule.clear',
]);

module.exports = {
  DOOR, REBUILD_OPERATIONS,
  mapCredentialType, credentialAddBody, credentialRemoveArgs,
  shiftAddBody, holidayAddBody, hhmmss,
};
