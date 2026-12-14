/**
 * Platform Admin device fleet — the "all devices" view.
 *
 * Source of truth for the global fleet is Simkura Core (every provisioned
 * device, claimed or not). We merge that with our `devices` table so each
 * row also carries the owning company (if claimed) and our cached live
 * state (status, battery, last_seen).
 *
 * Degrades gracefully when Simkura is unreachable — falls back to whatever
 * we have locally so the page still loads.
 */

const { query } = require('../../database/db');
const credentials = require('../../services/tenancy/providerCredentials');

function mergedRow({ hwId, simkura, local }) {
  return {
    hardware_device_id: hwId,
    provider:           local?.provider ?? simkura?.provider ?? 'simkura',
    device_name:        local?.device_name ?? null,
    device_type:        local?.device_type ?? simkura?.device_type ?? null,
    firmware_version:   local?.firmware_version ?? simkura?.firmware_version ?? null,
    company_id:         local?.company_id ?? null,
    company_name:       local?.company_name ?? null,
    claimed:            !!local?.company_id,
    in_simkura:         !!simkura,
    status:             local?.status ?? simkura?.status ?? 'unknown',
    door_state:         local?.door_state ?? null,
    battery_percent:    local?.battery_percent ?? null,
    carrier:            local?.carrier ?? null,
    signal_strength:    local?.signal_strength ?? null,
    last_seen:          local?.last_seen ?? simkura?.last_seen ?? null,
    // v2 has no registration timestamp on the device resource — our DB's
    // created_at (set at discovery/claim) is the best available.
    registered_at:      local?.created_at ?? null,
  };
}

// ── GET /api/platform/devices ─────────────────────────────────────────────────
async function list(req, res, next) {
  try {
    // 1. Pull from Simkura. If it fails we still want our local view.
    let simkuraDevices = [];
    // A credential reaches only its own account's devices, so the fleet is
    // the union of every connection's list (plus platform fallbacks, if allowed).
    let simkura = { available: false, error: null, count: 0, sources: 0 };
    const errors = [];
    try {
      const sources = await credentials.listSources();
      simkura.available = sources.length > 0;
      simkura.sources = sources.length;
      const seen = new Set();
      for (const src of sources) {
        try {
          for (const f of await src.adapter.fleet.list(src.ctx)) {
            if (f?.device_id && !seen.has(f.device_id)) {
              seen.add(f.device_id);
              simkuraDevices.push({ device_id: f.device_id, provider: src.provider, ...f.columns });
            }
          }
        } catch (err) {
          errors.push(`${src.id}: ${err.message || 'request failed'}`);
        }
      }
      simkura.count = simkuraDevices.length;
    } catch (err) {
      errors.push(err.message || 'Simkura request failed');
    }
    if (errors.length) simkura.error = errors.join('; ');

    // 2. Our DB view of every device, joined to the owning company.
    const { rows: dbRows } = await query(
      `SELECT d.id, d.device_id, d.provider, d.device_type, d.firmware_version,
              d.device_name, d.location, d.status, d.door_state, d.battery_percent,
              d.carrier, d.signal_strength,
              d.power_mode, d.last_seen, d.company_id, d.created_at, d.updated_at,
              c.name AS company_name
         FROM devices d
    LEFT JOIN companies c ON c.id = d.company_id
        WHERE d.deleted_at IS NULL`
    );

    // 3. Merge by the canonical device id (v2 `device.id`, normalized to
    //    .device_id by the client).
    const dbByHwId = new Map(dbRows.map((d) => [d.device_id, d]));
    const seenHwIds = new Set();
    const merged = [];

    for (const s of simkuraDevices) {
      const hwId = s.device_id;
      if (!hwId) continue;
      seenHwIds.add(hwId);
      merged.push(mergedRow({ hwId, simkura: s, local: dbByHwId.get(hwId) }));
    }

    // Any DB-known device Simkura didn't return (shouldn't happen often;
    // could mean the device was deleted in Simkura but we still have it).
    for (const d of dbRows) {
      if (!seenHwIds.has(d.device_id)) {
        merged.push(mergedRow({ hwId: d.device_id, simkura: null, local: d }));
      }
    }

    // Sort: unclaimed first (action items), then by company name, then by hw id.
    merged.sort((a, b) => {
      if (a.claimed !== b.claimed) return a.claimed ? 1 : -1;
      if ((a.company_name ?? '') !== (b.company_name ?? '')) {
        return (a.company_name ?? '').localeCompare(b.company_name ?? '');
      }
      return a.hardware_device_id.localeCompare(b.hardware_device_id);
    });

    return res.json({
      devices: merged,
      total:   merged.length,
      claimed_count:   merged.filter((d) => d.claimed).length,
      unclaimed_count: merged.filter((d) => !d.claimed && d.in_simkura).length,
      simkura,
    });
  } catch (err) {
    return next(err);
  }
}

// ── POST /api/platform/devices/sync ───────────────────────────────────────────
// Manual trigger for the device-discovery worker. Pulls every device from
// Simkura right now and inserts any newcomers as unclaimed rows in our
// `devices` table — same code path as the daily scheduled run.
async function syncNow(req, res, next) {
  try {
    const worker = require('../../hardware/workers/discoveryWorker');
    const result = await worker.tick();
    return res.json({ ok: true, ...result });
  } catch (err) {
    return res.status(502).json({
      error: 'Bad Gateway',
      message: err.message || 'Simkura discovery failed',
    });
  }
}

module.exports = { list, syncNow };
