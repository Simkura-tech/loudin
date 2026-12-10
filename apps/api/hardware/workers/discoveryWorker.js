/**
 * Device-discovery worker (every hardware provider).
 *
 * Once a day, asks each provider connection for its device list
 * (adapter.fleet.list) and INSERTs any device we don't already know about
 * into our `devices` table. A device listed through an ACCOUNT's own
 * credential belongs to that account, so its row is created already
 * claimed; one listed through a platform-wide fallback is unclaimed
 * (company_id IS NULL) for an end-user admin to claim through the add-device
 * flow.
 *
 * Idempotent: INSERT … ON CONFLICT (device_id) DO NOTHING means a re-run
 * never duplicates rows; rows already claimed by any tenant are left
 * completely untouched.
 *
 * Lives inline in the api process — same pattern as eventsWorker. If we
 * ever HA the api, gate this behind a leader election so only one
 * instance pulls.
 *
 * Env knobs:
 *   SIMKURA_DISCOVERY_ENABLED       'false' to disable (default: enabled)
 *   SIMKURA_DISCOVERY_INTERVAL_MS   how often to run (default: 24h)
 */

const { bindValue } = require('../columns');
const db = require('../../database/db');
const query = (...args) => db.query(...args);
const credentials = require('../../services/tenancy/providerCredentials');

// Hardware-profile columns a provider may report with a device list.
const PROFILE_COLUMNS = ['manufacturer', 'hardware_version', 'num_doors', 'deployed',
                         'capabilities', 'features', 'supported'];

const INTERVAL_MS    = parseInt(process.env.SIMKURA_DISCOVERY_INTERVAL_MS, 10) || 24 * 60 * 60 * 1000;
const ENABLED        = process.env.SIMKURA_DISCOVERY_ENABLED !== 'false';
const START_DELAY_MS = 15_000; // give the api a moment to settle; runs after eventsWorker's first tick

let timer = null;
let running = false;             // re-entrancy guard
let current = null;              // promise of the cycle in flight, for discoverCompany to wait on
let lastLoggedError = null;      // dedupe repeated identical errors

/** Default display name for a freshly discovered device. Hardware ids are
 *  usually UUID-shaped — last 6 chars are the most human-friendly handle. */
function defaultName(hwId) {
  if (!hwId) return 'Unclaimed device';
  return hwId.length > 6 ? `Device ${hwId.slice(-6)}` : `Device ${hwId}`;
}

/**
 * Turn an adapter's DeviceFacts into the row shape our `devices` table
 * expects, filling Loudin's defaults for what the provider didn't say.
 */
function rowFromFacts(facts, provider) {
  if (!facts?.device_id) return null;
  const c = facts.columns ?? {};
  const row = {
    device_id:        facts.device_id,
    provider,
    device_type:      c.device_type || 'unknown',
    firmware_version: c.firmware_version || null,
    device_name:      defaultName(facts.device_id),
    status:           c.status === 'online' ? 'online' : 'offline', // the column's CHECK has no 'unknown'
    door_state:       'unknown',
    power_mode:       'active',
    last_seen:        c.last_seen || null,
  };
  for (const col of PROFILE_COLUMNS) row[col] = c[col] ?? null;
  return row;
}

/**
 * Insert one discovered device. Returns 'inserted' if a new row was created,
 * 'skipped' if a row already existed for that hardware id (we don't touch
 * existing rows; the state-sync worker keeps their profile current).
 *
 * `companyId` is set when the device came from a company's own key: that key
 * reaches only the company's devices, so ownership is certain and the row is
 * created already claimed (or an existing unclaimed row is adopted).
 * Without it (platform key) the row is unclaimed.
 */
async function upsertUnclaimed(row, companyId = null) {
  const cols = ['device_id', 'provider', 'device_type', 'firmware_version', 'device_name',
                'status', 'door_state', 'power_mode', 'last_seen', ...PROFILE_COLUMNS];
  const r = await query(
    `INSERT INTO devices (${cols.join(', ')})
     VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})
     ON CONFLICT (device_id) DO NOTHING
     RETURNING id`,
    cols.map((col) => bindValue(col, row[col]))
  );
  if (companyId != null) {
    await query(
      `UPDATE devices SET company_id = $2, updated_at = NOW()
        WHERE device_id = $1 AND company_id IS NULL AND deleted_at IS NULL`,
      [row.device_id, companyId]
    );
  }
  return r.rowCount > 0 ? 'inserted' : 'skipped';
}

/**
 * One sync cycle. Refreshes the board catalog, then pulls every device in
 * every provider connection and INSERTs any unknowns. Returns counts; throws on
 * upstream failure (the timer loop catches and logs).
 */
async function tick({ companyId = null, provider = null } = {}) {
  if (running) return { fetched: 0, inserted: 0, skipped: 0, busy: true };
  running = true;
  let done;
  current = new Promise((resolve) => { done = resolve; });
  try {
    // Optionally one account's credential only (a company that just saved a key).
    const sources = (await credentials.listSources())
      .filter((x) => (companyId == null || x.companyId === companyId)
                  && (provider == null || x.provider === provider));
    if (sources.length === 0) {
      return { fetched: 0, inserted: 0, skipped: 0, skipped_reason: 'not_configured' };
    }

    // Model catalog first (providers that publish one): it is what a device
    // row falls back to for feature gating, so it should exist before the
    // device does. A catalog failure is logged but never blocks discovery.
    let boards = 0;
    for (const adapter of new Set(sources.map((x) => x.adapter))) {
      if (typeof adapter.fleet.refreshCatalog !== 'function') continue;
      const src = sources.find((x) => x.adapter === adapter);
      try {
        boards += await adapter.fleet.refreshCatalog(src.ctx);
      } catch (err) {
        console.error(`[discovery] ${adapter.id} catalog refresh failed:`, err.message);
      }
    }

    // One pass per credential: an account's credential lists that account's devices.
    let fetched = 0;
    let inserted = 0;
    let skipped  = 0;
    let failedSources = 0;
    let lastErr = null;
    for (const src of sources) {
      let list;
      try {
        list = await src.adapter.fleet.list(src.ctx);
      } catch (err) {
        failedSources += 1;
        lastErr = err;
        console.error(`[discovery] ${src.id} failed:`, err.message);
        continue;
      }
      fetched += list.length;
      for (const facts of list) {
        const row = rowFromFacts(facts, src.provider);
        if (!row) { skipped += 1; continue; }
        try {
          const verdict = await upsertUnclaimed(row, src.companyId);
          if (verdict === 'inserted') inserted += 1;
          else                        skipped  += 1;
        } catch (err) {
          console.error('[discovery] insert failed for', row.device_id, '—', err.message);
          skipped += 1;
        }
      }
    }
    // Every source failing is a failed cycle (so it's logged and surfaced);
    // a partial failure was already logged per source.
    if (failedSources === sources.length && lastErr) throw lastErr;

    lastLoggedError = null;
    if (inserted > 0 || process.env.NODE_ENV !== 'production') {
      console.log(`[discovery] ${fetched} from providers (${sources.length} connection${sources.length === 1 ? '' : 's'}) · ${inserted} new · ${skipped} already known · ${boards} model(s) in catalog`);
    }
    return { fetched, inserted, skipped, boards, sources: sources.length, failed_sources: failedSources };
  } catch (err) {
    const msg = err.message || String(err);
    if (msg !== lastLoggedError) {
      console.error('[discovery] cycle failed:', msg);
      lastLoggedError = msg;
    }
    throw err;
  } finally {
    running = false;
    current = null;
    done();
  }
}

/**
 * Discover one company's devices now (after it saves or replaces a provider
 * key). Waits out a cycle already in flight, since that one may have read the
 * key list before the save, then runs a pass for just this company. Never
 * throws: callers fire and forget, and failures are logged.
 */
async function discoverCompany(companyId, provider = null) {
  try {
    while (current) await current;
    return await tick({ companyId, provider });
  } catch (err) {
    console.error(`[discovery] pass for company ${companyId} failed:`, err.message);
    return null;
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
    console.log('[discovery] disabled via SIMKURA_DISCOVERY_ENABLED=false');
    return;
  }
  if (timer) return;
  const hrs = Math.round(INTERVAL_MS / 3600_000 * 10) / 10;
  console.log(`[discovery] starting — every ${hrs}h, first tick in ${START_DELAY_MS / 1000}s`);
  scheduleNext(START_DELAY_MS);
}

function stop() {
  if (timer) { clearTimeout(timer); timer = null; }
}

module.exports = { start, stop, tick, discoverCompany, _internal: { rowFromFacts } };
