'use strict';

/**
 * EXPERIMENTAL — the contract below has one real implementation (Simkura) and
 * one in-memory example. Expect it to change when the first second vendor is
 * integrated; do not build a provider you can't rework yet.
 *
 * Hardware provider registry — the one place Loudin learns which access-
 * control hardware it can drive.
 *
 * A *provider* is an adapter that translates Loudin's vendor-neutral model
 * (devices, doors, credentials, shifts, holidays, events) to one vendor's
 * API. Simkura is the reference implementation (hardware/simkura/adapter.js);
 * hardware/example/adapter.js is a minimal in-memory one to copy.
 *
 * The full guide is docs/integrations/adding-a-hardware-provider.md. This
 * file holds the contract in code (JSDoc below), the registry, and
 * assertAdapter() — the shape check that the conformance tests and the
 * registry both run, so a half-finished adapter fails loudly at boot.
 *
 * ── The contract ────────────────────────────────────────────────────────────
 *
 * Every method takes a `ctx` first: an opaque connection object the adapter
 * itself builds (Simkura's is a SimkuraClient). Loudin never looks inside it.
 * It comes from either an account's own stored secret (`connect(secret)`) or
 * the platform-wide fallback (`fallback()`).
 *
 * @typedef {Object} DeviceFacts
 * @property {string} device_id     the provider's id for the device (opaque string)
 * @property {Object} columns       a partial `devices` row — see hardware/columns.js.
 *                                  Only columns the provider actually knows;
 *                                  anything omitted is left untouched.
 *
 * @typedef {Object} StepResult     one provider call in a multi-step operation
 * @property {string} command       short label shown in the UI, e.g. 'credentials.add'
 * @property {'ok'|'failed'|'skipped'} status
 * @property {string} [commandRef]  provider's id for an ASYNC command — Loudin
 *                                  stores it and waits for it to be confirmed
 *                                  (see commands.settle / events). Omit when the
 *                                  call completed synchronously.
 * @property {string} [detail]      human-readable reason for failed/skipped
 *
 * @typedef {Object} NormalizedEvent   what events.feed / events.webhook produce
 * @property {string} event_type       dotted, e.g. 'access.granted', 'door.opened',
 *                                     'device.battery_low', 'command.acked'
 * @property {string|null} device_id   provider device id
 * @property {string|null} event_id    provider's unique id for this event (dedupe key)
 * @property {string|null} [event_category]
 * @property {string|null} [timestamp] ISO-8601
 * @property {Object} data             event payload (credential/card info etc.)
 * @property {Object} [metadata]       e.g. { severity, door }
 *
 * @typedef {Object} HardwareProvider
 * @property {string} id               slug, [a-z0-9_-]; stored in devices.provider
 * @property {string} label            shown in the UI
 * @property {Object} credentials      how an ACCOUNT authenticates to this provider
 * @property {string} credentials.label        e.g. 'API key'
 * @property {string} [credentials.help]
 * @property {(secret: string) => (string|null)} credentials.validate
 *           cheap format check; return an error message or null
 * @property {(secret: string) => Promise<{ok: boolean, status?: number, error?: string}>} credentials.verify
 *           prove the secret works against the vendor before it is saved
 * @property {(secret: string) => any} connect     build a ctx from a stored secret
 * @property {() => (any|null)} fallback           platform-wide ctx (env / Integrations
 *           settings), or null when the platform holds no credential
 *
 * @property {Object} fleet
 * @property {(ctx) => Promise<DeviceFacts[]>} fleet.list     every device this ctx can see
 * @property {(ctx, id: string) => Promise<DeviceFacts>} fleet.get   one device, with live state.
 *           Throw an error with `.status = 404|403` when the ctx cannot see it
 * @property {(ctx, id: string) => Promise<{claimable: boolean, reason?: string, facts?: DeviceFacts}>} [fleet.lookup]
 *           optional read-only "find device" BEFORE claiming: whether this account
 *           could claim `id`, and what the device is. Without it Loudin falls
 *           back to fleet.get (works for devices the account already holds) and
 *           otherwise reports the device as unverified — the user may still claim.
 *           Never reveal who else holds a device
 * @property {(ctx, id: string) => Promise<void>} fleet.claim  take the device into the
 *           ctx's account. Error `.status = 409` when someone else holds it
 * @property {(ctx) => Promise<number>} [fleet.refreshCatalog]  optional: refresh hardware
 *           model data; return how many models were updated
 *
 * @property {Object} commands
 * @property {(ctx, id: string, cmd: {name: string, payload?: Object}) => Promise<{status: 'done'|'queued', commandRef?: string, raw?: any}>} commands.run
 *           name ∈ lock.unlock | lock.set-state | lock.configure | device.reboot.
 *           'queued' = accepted, will land later (battery/sleepy devices);
 *           'done' = already applied (always-on panels)
 * @property {(ctx, id: string) => Promise<Array<{id, command_type, status, attempts?, created_at?, expires_at?, error_message?}>>} [commands.queue]
 *           commands accepted but not yet delivered; omit if the provider has no queue
 * @property {(ctx, id: string, refs: string[]) => Promise<Map<string, 'sent'|'failed'>>} [commands.settle]
 *           look up the outcome of async commands by ref (polling fallback for
 *           when the confirming event never arrives). Refs still in flight are
 *           simply absent from the result
 *
 * @property {Object} access     pushing credentials / schedules to a device.
 *           Loudin owns the bookkeeping (which rows are pending, stamping,
 *           retries); the adapter only performs vendor calls. Each method
 *           returns StepResult data and never throws for a vendor failure.
 * @property {(ctx, id: string) => Promise<number>} [access.inFlight]
 *           how many earlier access commands have not reached the device yet
 * @property {(ctx, id: string, cred: Object) => Promise<{steps: StepResult[], ok: boolean, commandRef?: string}>} access.addCredential
 *           cred = a `credentials` row: credential_type 'pin'|'HID'|'mifare',
 *           credential_value, card_number, facility_code
 * @property {(ctx, id: string, cred: Object) => Promise<{steps: StepResult[], ok: boolean}>} access.removeCredential
 * @property {(ctx, id: string) => Promise<{steps: StepResult[], ok: boolean}>} access.clearCredentials
 * @property {(ctx, id: string, shifts: Object[]) => Promise<{steps: StepResult[], cleared: boolean, submitted: Array<{junctionId, commandRef?}>, failure: string|null}>} access.replaceShifts
 *           make the device's shift table EXACTLY `shifts` (rows carry
 *           junction_id, start_time, end_time, days_of_week 0–6 Sunday=0).
 *           `[]` clears it. `cleared` = the old table is gone
 * @property {(ctx, id: string, holidays: Object[]) => Promise<{steps: StepResult[], cleared: boolean, submitted: Array<{junctionId, commandRef?}>, failure: string|null}>} access.replaceHolidays
 *           same, for holidays (start_datetime, end_datetime, access_mode)
 *
 * @property {Object} events     how the provider's events reach Loudin. Implement
 *           feed, webhook, or both; Loudin runs whichever the admin selects.
 * @property {Object} [events.feed]
 * @property {(ctx, cursor: string|null, opts: {wait: number, limit: number}) => Promise<{events: NormalizedEvent[], nextCursor: string|null, hasMore: boolean}>} events.feed.poll
 *           cursor null = "start from now"
 * @property {(err) => (string|null)} [events.feed.resumeFrom]
 *           when poll() throws because the cursor is too old, return the cursor to resume from
 * @property {Object} [events.webhook]
 * @property {(raw: Buffer, headers: Object) => boolean} events.webhook.verify
 * @property {(raw: Buffer, headers: Object) => NormalizedEvent[]} events.webhook.parse
 *
 * @property {Object} [descriptor]   the Integrations-page card (see
 *           docs/integrations/adding-an-integration.md); registered for you
 */

/**
 * ── Capability vocabulary ────────────────────────────────────────────────────
 *
 * What a device can do is declared in three tiers on its `devices` row
 * (columns `capabilities`, `features`, `supported`; plus `card_formats`,
 * `num_doors`, `power_type`, `connectivity_transport`). The UI gates and
 * describes features from these ONLY. The names below are Loudin's neutral
 * vocabulary; the set is additive — an adapter may introduce a name, and an
 * unknown one is shown with a prettified label until the UI learns it.
 *
 *   capabilities (blocks that exist at all)
 *     lock-control      remote unlock / lock state / lockdown
 *     credential-store  holds PIN / card credentials on the device
 *     schedules         shifts, door schedule and holidays
 *     power             reports power state / battery
 *     connectivity      reports its network transport and signal
 *
 *   features (yes/no flags, true = present)
 *     door-position-sensing   reports open/closed, not just locked/unlocked
 *
 *   supported (allowed values per field, keyed by path)
 *     doors.reader.technology   prox | smartcard | nfc | ble | multi
 *     cardFormats               pin | 26-bit | mifare-1k | hid-34 | hid-37 …
 *
 * Declare only what the hardware really does — "unknown" must be left out,
 * never guessed, because a missing capability is shown as unsupported.
 */
const CAPABILITIES = ['lock-control', 'credential-store', 'schedules', 'power', 'connectivity'];
const FEATURES = ['door-position-sensing'];

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;

const REQUIRED = [
  'credentials.validate', 'credentials.verify', 'connect', 'fallback',
  'fleet.list', 'fleet.get', 'fleet.claim',
  'commands.run',
  'access.addCredential', 'access.removeCredential', 'access.clearCredentials',
  'access.replaceShifts', 'access.replaceHolidays',
];

function at(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

/**
 * Check an adapter against the contract's shape. Returns a list of problems
 * (empty = well-formed). Used by register() and by the conformance suite.
 */
function assertAdapter(adapter) {
  const problems = [];
  if (!adapter || typeof adapter !== 'object') return ['adapter must be an object'];
  if (typeof adapter.id !== 'string' || !ID_PATTERN.test(adapter.id)) {
    problems.push('id must be a lowercase slug ([a-z0-9_-], ≤ 40 chars)');
  }
  if (typeof adapter.label !== 'string' || !adapter.label) problems.push('label is required');
  if (!adapter.credentials || typeof adapter.credentials.label !== 'string') {
    problems.push('credentials.label is required');
  }
  for (const path of REQUIRED) {
    if (typeof at(adapter, path) !== 'function') problems.push(`${path} must be a function`);
  }
  const ev = adapter.events;
  const hasFeed = typeof ev?.feed?.poll === 'function';
  const hasHook = typeof ev?.webhook?.verify === 'function' && typeof ev?.webhook?.parse === 'function';
  if (!hasFeed && !hasHook) {
    problems.push('events must provide feed.poll and/or webhook.verify + webhook.parse');
  }
  return problems;
}

const adapters = new Map();

/** Register an adapter. Throws if it does not satisfy the contract. */
function register(adapter) {
  const problems = assertAdapter(adapter);
  if (problems.length) {
    throw new Error(`Hardware provider "${adapter?.id ?? '?'}" is invalid:\n  - ${problems.join('\n  - ')}`);
  }
  if (adapters.has(adapter.id)) throw new Error(`Hardware provider "${adapter.id}" is already registered`);
  adapters.set(adapter.id, adapter);
  return adapter;
}

/** The adapter for a provider id, or throws (a device row naming an unknown provider is a bug). */
function get(id) {
  const a = adapters.get(id);
  if (!a) throw new Error(`Unknown hardware provider "${id}"`);
  return a;
}

function has(id) { return adapters.has(id); }
function list() { return [...adapters.values()]; }

/** Test hook: forget a provider (never used in production code). */
function _unregister(id) { adapters.delete(id); }

module.exports = { register, get, has, list, assertAdapter, _unregister, ID_PATTERN, CAPABILITIES, FEATURES };
