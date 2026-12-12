# Simkura Device Integration

> Simkura is one **hardware provider** among several possible; this page covers
> the Simkura adapter. How providers plug in is in
> [Adding a hardware provider](./adding-a-hardware-provider.md).

How Loudin talks to [Simkura](https://simkura.com) lock hardware. All device
traffic flows through Simkura's cloud REST API — Loudin never speaks MQTT or
connects to a device directly. Three channels:

1. **Outbound REST** — commands and reads against the Simkura API
2. **Device events** — pulled from Simkura's **event feed** (default) or pushed
   to Loudin by **webhook**; same events, same pipeline (see
   [Device events](#device-events-feed-or-webhook))
3. **Polling workers** — device discovery and state sync, inline in the API process

Integration code lives in [`apps/api/hardware/simkura/`](../../apps/api/hardware/simkura/).

> **Where Loudin connects:** every deployment is an **installer account on the
> Loudin community instance** (`https://loudin.simkura.com`, the default for
> `SIMKURA_API_URL`), so a fork only supplies an API key. Loudin speaks the
> Simkura **v2** API — device-addressed commands (`/api/v2/devices/:id/unlock`,
> no door in the path) — see [docs.simkura.com](https://docs.simkura.com).

---

## Configuration

| Variable | Purpose |
|---|---|
| `SIMKURA_API_URL` | Simkura **instance** host — default `https://loudin.simkura.com`. Host only; the client appends `/api/v2` and tolerates a pasted trailing `/api` |
| `SIMKURA_API_KEY` | Platform API key, sent as `Authorization: Bearer …` on every call. Defaults to Simkura's **public sandbox key** (`sk_demo_simkura_sandbox` — read-only, three fixture devices, [documented here](https://docs.simkura.com/authentication/)); use your `sk_live_…` key for real hardware |
| `SIMKURA_EVENTS` | `feed` (default) or `webhook` — how device events arrive. Also a dropdown on the Integrations tab |
| `SIMKURA_WEBHOOK_SECRET` | Webhook mode only: HMAC secret for verifying inbound webhooks |
| `SIMKURA_REQUIRE_COMPANY_KEYS` | `true` → refuse door commands for a customer with no key of their own, instead of using the platform key |
| `KEY_ENCRYPTION_SECRET` | Encrypts customers' stored Simkura keys; falls back to `JWT_SECRET`. Set it explicitly in production |
| `SIMKURA_API_TIMEOUT` | Per-request timeout, ms (default 10000) |
| `SIMKURA_RETRY_MAX_ATTEMPTS` / `_BASE_DELAY_MS` / `_MAX_DELAY_MS` / `_JITTER_MS` | Retry tuning (defaults 3 / 1000 / 8000 / 500) |

URL, key and event mode can also be set at runtime from the platform-admin
**Integrations** tab; a value saved there (stored in
`platform_config`) wins over the env var, and clearing it reverts to env.
Timeout and retry knobs are env-only.

With no URL/key configured the client is inert: device features sit idle,
command endpoints return `503`, and the rest of the app works normally.

**Health check:** `GET /api/health/simkura` probes the API with the effective
credentials and reports `connected` / `not_configured` / an upstream status.

**Retry policy:** only network errors, timeouts, and HTTP ≥ 500 are retried
(exponential backoff with jitter). 4xx responses fail immediately — a bad
API key surfaces as an instant 401, not a hung request.

## Connecting this deployment as an installer

**Integrations → Simkura (devices) → Connect to Simkura** (platform admin) makes this deployment an installer account on
its Simkura instance. It is a handshake, so no password or key is typed anywhere:

1. The button asks the instance for an approval link (`POST /api/connect/start`) and opens it in a new tab.
2. Someone signs in to Simkura as an installer admin (or creates an installer account there), **adds a payment card**
   when the instance asks for one, and clicks **Approve**. The card is entered on Simkura's own page (Stripe's hosted form)
   and saved on that installer's account, never in Loudin; the company then manages it from its Simkura Billing page.
   The installer is billed by Simkura for the live devices under it, which include the end users Loudin creates;
   Loudin itself does not bill anyone.
3. Loudin, polling from its own API, collects an installer credential (`ic_…`) once. It is stored encrypted in
   `platform_config` (same key as customers' Simkura keys) and never sent to the browser.

Connect sends the signed-in admin's email. On the Simkura approval page the approver can add that email as an admin of the
installer (an emailed invitation to set a password), so the same email signs in to both Loudin and Simkura; no password is
copied and each side keeps its own password and MFA. If that email already belongs to a different Simkura account the
approval is refused until it is changed.

The panel then shows which installer this deployment is, with **Verify** (`GET /api/provision/me`) and **Disconnect**
(revokes the credential on Simkura, then forgets it). One deployment connects to one installer; connecting again from the
same installer replaces the credential. The handshake needs only the **Instance URL**, not an API key.

This credential is separate from the fallback API key above: it is for provisioning end-user accounts and their keys on
Simkura. Code: `services/platform/simkuraConnection.js`, `hardware/simkura/connectClient.js`,
`controllers/platform/platformSimkuraConnection.js`. The Simkura side is documented in Simkura Core,
`docs/integrations/CONNECT_APP.md`. `LOUDIN_DEPLOYMENT_NAME` sets the name Simkura's approval page shows (default
`Loudin (<host of FRONTEND_URL>)`).

## End users are set up on Simkura automatically

While this deployment is connected as an installer, each new **end-user company** (platform-admin provisioning, an
installer adding a customer, or self-signup) is set up on Simkura right after it is created, in three idempotent steps
(`services/platform/simkuraProvisioning.js`):

1. **Account**: an end-user account under this installer (`POST /api/provision/end-users`, keyed by the Loudin company id,
   so a retry never duplicates). Recorded in `company_simkura_accounts`.
2. **API key**: minted for that account and saved as the company's own key (the same encrypted slot as **Settings → Device
   access**), unless the company already has one.
3. **Webhook**: registered for that account at the **Webhook public URL** below, when one is set. Each webhook has its own
   signing secret, stored encrypted in `company_simkura_webhooks`; the receiver finds it by the `X-Webhook-ID` header and
   falls back to the platform-wide secret for anything else.

It never blocks creating the company. A failure is logged and the company is counted as "not fully set up" on the
Simkura panel, where **Set up now** retries it. That button also sets up companies that existed before the connection
(companies that already have their own key keep it). If the new key is not accepted yet (for example the installer has
no payment method on Simkura), the setup still completes and the panel shows the reason.

**Status follows the company.** A company that is suspended, canceled or deleted has its Simkura account deactivated (its
users cannot sign in there and its keys stop working; nothing is deleted). Reactivating the company reactivates the
account, and sets it up if it never was. This runs right after the change, and every 5 minutes a reconciler catches
changes made outside the API process (the scheduled-cancellation script) and retries any call that failed
(`SIMKURA_STATUS_SYNC_INTERVAL_MS`, or `SIMKURA_STATUS_SYNC_ENABLED=false`). Companies are never deleted on Simkura.

Without a Webhook public URL no webhooks are created and events arrive by the feed, as before.

## Per-customer API keys

Each end-user company can save **its own** Simkura API key under
**Settings → Device access** (`GET/PUT/DELETE /api/workspace/simkura-key`,
admin-only; an installer working in a customer's service session may manage it
for them). Door commands for that company's devices — unlock, set-state,
configure, push, clear and the queue view — are sent with it instead of the
platform key, so a customer's access is revocable on its own and one leaked
key never reaches another customer's doors.

- The key is **verified against Simkura before it is saved**, stored
  **encrypted** (AES-256-GCM, key derived from `KEY_ENCRYPTION_SECRET`), shown
  only as its last four characters, and never returned by any endpoint.
  Replacing a key revokes the old one (soft revoke, `company_provider_keys`,
  migration 095); saves and revokes are audit-logged.
- A company with no key uses the platform key. Set
  `SIMKURA_REQUIRE_COMPANY_KEYS=true` to refuse (HTTP 409) instead.
- **Background workers follow the keys.** A Simkura key reaches only its own
  end user's devices, so the fleet is the union of every key's view: discovery
  and state sync read each company's devices with that company's key (devices
  a key lists are adopted into that company), and the event feed runs **one
  long-poll per key** with its own cursor (`simkura_event_cursor:<companyId>`).
  Keys added, replaced or revoked are picked up within a minute. The platform
  key is only a fallback source (sandbox / single-tenant) and is dropped when
  `SIMKURA_REQUIRE_COMPANY_KEYS=true`.
- **Claiming a device** uses the claiming company's key: if its account does
  not hold the device yet, Loudin claims it into that account
  (`POST /v2/devices/:id/claim`); one held by another account answers 409.
- **Platform admins** assign a key per end user from **Accounts → the account**
  (`/api/companies/:id/simkura-key`); the Accounts list shows who has one.

## Device identity

The canonical identifier everywhere is Simkura's **`device.id`** — an opaque
string (e.g. `nrf-352656…`) that matches the id in URLs and webhook
payloads. Loudin stores it as `devices.device_id` and uses it in all REST
paths below.

## Outbound REST calls

All calls are v2. Commands are addressed to the device — there is no door in
the path; `?door=N` is added only for door-scoped commands on a door other than
1 (credentials, shifts and holidays are stored once per device):

| Method & path | Used for |
|---|---|
| `GET /api/v2/boards` | Public hardware catalog — every board generation with its `capabilities` / `features` / `supported` tiers. Mirrored into `device_boards` by the discovery worker (see below) |
| `GET /api/v2/devices?limit&page` | Fleet list (paginated ×100 internally) — each item is the device "spine" (`meta`, `device`, `capabilities`, `features`, `supported`); also the reachability probe |
| `GET /api/v2/devices/:id` | Full device resource **with state embedded** (v2 has no separate `/state` endpoint): the spine plus effective `cardFormats`, per-door lock state and counts, power/battery, connectivity, firmware |
| `POST /devices/:id/unlock`, `PUT …/lock-state`, `PATCH …/lock-config`, `PATCH …/config`, `POST …/reboot` | Lock control and configuration. `lock-config` is the per-door latch/reader record; `config` is device-level (battery chemistry) |
| `POST/DELETE …/credentials[/:id]`, `POST/DELETE …/shifts`, `POST/DELETE …/holidays`, `PUT/DELETE …/schedule` | Access data (passthrough mode). Clears take `?confirm=all`. All **asynchronous**: 202 returns a queued-command record (`cmd_…`), delivery happens on the device's next wake |
| `GET /api/v2/devices/:id/commands[/:commandId]` | Command records — without a status filter this is the active queue (queued + sending). Statuses: `queued → sending → sent → acked`, or `failed` / `cancelled` / `expired` |
| `GET /api/v2/events` | The event feed (pull) — see below |
| `GET/POST/PUT/DELETE /api/v2/webhooks…` | Webhook registration (webhook mode only), plus `/test`, `/rotate-secret`, `/deliveries`. camelCase fields; the signing secret is returned once, top-level |

Commands are queued by Simkura and delivered when the device wakes — a
sleeping lock holds its queue until its next check-in. Queue semantics:
singleton command types (unlock, lock-state, config, reboot) keep only the
newest pending instance per device; data records (credentials, shifts,
holidays, schedule) always stack — which is why Loudin pre-flights pushes
(below) rather than blindly re-queueing.

## Device events: feed or webhook

A door reports everything it does — card swipes, lock changes, battery alarms,
going offline — to Simkura as **events**. Loudin receives them one of two ways.
Both carry the same v2 envelope and go through the same pipeline
(`routes/webhooks.js` → `normalizeEvent` → `insertEvent`), and they de-duplicate
against each other on the event id, so switching modes never loses or doubles
an event. Choose with `SIMKURA_EVENTS` or the **Device events** dropdown on the
Integrations tab (takes effect immediately); that page also shows live feed
health.

| | **Event feed** (default) | **Webhook** |
|---|---|---|
| Direction | Loudin calls Simkura | Simkura calls Loudin |
| Needs | An API key, nothing else | A public HTTPS URL, a signing secret, one-time registration |
| Latency | Seconds (20s long-poll) | Immediate |
| Downtime | Catches up from its cursor (Simkura keeps events 14 days) | Simkura retries, then disables the webhook after 10 consecutive failures |
| Best for | Forks, installers, development, small deployments | Production with a public endpoint |
| Per-customer keys | Followed automatically (one loop per key) | **Not covered** — a webhook belongs to one Simkura account; `register-webhook.js` registers it on the fallback key's account only |

### Event feed (default)

`hardware/workers/eventFeedWorker.js` long-polls `GET /api/v2/events` and
persists its cursor in `platform_config` (`simkura_event_cursor`) **after** each
page is processed (at-least-once; ingest is idempotent). A fresh install starts
from "now" and does not replay history. A cursor older than the retention
window answers `410 cursor_expired`; the worker resumes from the
`oldestCursor` it carries. A single failing insert is logged and skipped so it
can't wedge the cursor. It runs inline in the API process (one instance per
API key). Tuning: `SIMKURA_EVENT_FEED_WAIT_MS` (default 20000, max 25000),
`_LIMIT` (100), `_IDLE_MS` (5000).

### Webhook

Simkura POSTs device events to **`POST /api/webhooks/simkura`**.

- **Envelope**: Loudin registers with `payloadVersion: "v2"` — deliveries
  arrive as the versioned camelCase envelope (`apiVersion`, `id: evt_…`,
  `type`, `deviceId`, `door`, `severity`, `data`). The legacy v1 envelope is
  still parsed (normalized onto the same internal shape), so retries enqueued
  before a flip keep working. Top-level `door` is stored in the event's
  metadata.
- **Verification**: `X-Webhook-Signature` is the v2 timestamp-bound scheme —
  `t=<unix>,v2=<hex HMAC-SHA256 of "<t>.<raw body>">` keyed with the signing
  secret; deliveries older than `SIMKURA_WEBHOOK_TOLERANCE_S` (default 300) are
  rejected, so a captured request can't be replayed. The legacy body-only hex
  signature is also accepted. Invalid or missing signature → `401`. This is the
  only gate — the route has no session auth.
- **Response contract**: Loudin ACKs `200 {"received": true}` immediately and
  processes the event asynchronously (Simkura expects a 2xx within 10s).
- **Idempotency**: events are inserted with
  `ON CONFLICT (simkura_event_id) DO NOTHING`, so retries never duplicate rows.
- **Registering the receiver**: `node apps/api/scripts/register-webhook.js`
  (idempotent; needs the webhook public URL — set it on the Integrations tab or
  as `SIMKURA_WEBHOOK_PUBLIC_URL`; `--regenerate` rotates the secret). It
  stores the signing secret in the platform integration settings, where the
  receiver resolves it per request; `SIMKURA_WEBHOOK_SECRET` remains the env
  fallback.

### What happens to an event

Every event is stored in `device_events`, routed to the owning company by
the device's hardware id. For access events, the presented PIN or
card number is value-matched against the company's `credentials` so the
activity feed can show *who* opened the door.

| Event type | Effect on the device row |
|---|---|
| `lock.state_changed` | Updates `door_state` (`locked`/`unlocked`/`lockdown`), marks online |
| `device.wake` | `power_mode='active'`, marks online |
| `device.sleep` | `power_mode='sleep'` |
| `device.online` / `device.offline` | Platform-derived reachability edges → `status` (offline deliberately does **not** touch `last_seen`, so the offline-alert sweep still measures true staleness) |
| `health.battery_low` / `battery_dead` / `battery_recovered` | Updates `battery_health` (+ `battery_percent` when carried); dead/recovered also relay to Loudin's [outbound webhooks](./webhooks.md) as `device.battery_dead` / `device.battery_recovered` |
| `command.sent` | Liveness bump; when `data.commandRef` matches a pushed credential/shift row, stamps its `synced_at` — the command reached the device (see [sync trail](#pushing-credentials--schedules)) |
| `command.acked` | Liveness bump; the device **confirmed** it applied the command — stamps `synced_at` the same way (the strongest signal) |
| `command.failed` / `command.expired` | No device mutation; `data.commandRef` clears `submitted_at` on the matching row so the next push re-sends it (`expired` = the command outlived its `expiresIn` before the device woke) |
| `device.reconnect`, `device.restart`, `access.granted`, `access.denied`, `health.reader_wedged`, `health.recovery_boot` | Liveness bump (`last_seen`) |
| `device.deployed` / `undeployed` | Stored only — no device mutation |
| anything else | Stored for the event feed; no device mutation (new Simkura event types need no migration) |

Synthetic test events (fired from the Simkura dashboard, marked
`isTest: true`) are stored for the feed but never mutate device state.

**Registering the receiver**: `node apps/api/scripts/register-webhook.js`
(idempotent; needs the webhook public URL — set it on the Integrations tab
or as `SIMKURA_WEBHOOK_PUBLIC_URL`; `--regenerate` rotates the secret).
Creates with `payload_version: "v2"`, and flips a pre-v2 registration to v2
on re-run — safe mid-flight, since the receiver accepts both shapes. The
script stores the signing secret in the platform integration settings
("Webhook signing secret" on the Integrations tab), where the receiver
resolves it per request — `SIMKURA_WEBHOOK_SECRET` remains the env
fallback for env-only deployments.

## Background sync workers

Both run inline in the API process (started from `server.js`):

- **Device discovery** — every 24h (`SIMKURA_DISCOVERY_INTERVAL_MS`), lists
  the fleet and inserts unknown devices as **unclaimed** rows
  (`company_id IS NULL`) carrying the spine's hardware profile (see below);
  existing rows are never touched. Each tick first refreshes the **board
  catalog** (`GET /v2/boards` → `device_boards`, migration 086,
  `hardware/simkura/boardCatalog.js`): rows are upserted by
  (manufacturer, board) and never deleted, and a catalog failure is logged
  without blocking device discovery. Every device the API returns embeds
  its resolved catalog entry as `board` (display name plus the board's
  tiers). **The board catalog is the authority** for feature gating and for
  the `readerTechnology` guard on `lock.configure`; a device's own reported
  tiers are only consulted for a board the catalog doesn't list, and the
  SB6 contract fallback covers the rest. Migration 086 seeds the SB6 so the
  catalog is never empty where Simkura is unconfigured. Trigger manually with
  `POST /api/platform/devices/sync`. Disable:
  `SIMKURA_DISCOVERY_ENABLED=false`.
- **State sync** — every 10min (`SIMKURA_STATE_SYNC_INTERVAL_MS`), polls
  each device's v2 resource and mirrors it onto the row (status, lock state,
  door position and override, reader protocol / secure-channel status /
  installer-recorded technology, battery percentage, **health** — `dead`
  means the motor can't actuate — and chemistry, firmware, signal, latch
  interval, firmware-reported record counts; the v1-era `osdp_stage`,
  `config_card_type`, `deep_sleep_duration_s` and `fw_door_shift_count`
  columns were dropped in migration 087). Simkura's four-value device status
  (`awake` / `asleep` / `offline` / `unknown`) is mapped to the column's
  `online` / `offline`, together with the **hardware
  profile**: `manufacturer`,
  `hardware_version`, `num_doors`, `power_type`, `connectivity_transport`,
  `deployed`, and the three capability tiers `capabilities` / `features` /
  `supported` plus the device's effective `card_formats` (migration 085,
  mapped by `hardware/simkura/hardwareProfile.js`). The profile is what the
  UI gates features on per board; it is mirrored even for devices that have
  never checked in. Claiming a device writes it too, so a fresh claim is
  gateable before the next poll. Multi-door devices are mirrored as door 1 only for now. This
  poll is the **only** path that can mark a device offline — webhooks only
  arrive from live devices. `last_seen` never moves backwards (webhooks and
  polls both bump it). Each refresh also reconciles pushed-but-unconfirmed
  credential/shift rows against the device's v2 command records — the
  fallback for the `command.*` events (only costs a
  request when something is outstanding). Also refreshed on demand when a
  device detail page loads. Disable: `SIMKURA_STATE_SYNC_ENABLED=false`.

An **offline alert sweep** rides along with state sync: a claimed device
unseen for `SIMKURA_OFFLINE_ALERT_HOURS` (default 48) emits one
`device.offline_extended` [outbound webhook](./webhooks.md) per offline
episode.

## Provisioning lifecycle

How a lock goes from Simkura's cloud to an end-user company:

1. **Exists in Simkura** — provisioned on the Simkura side; discovery (or a
   direct claim) makes it visible to Loudin as an unclaimed device.
2. **Search** — `GET /api/devices/unclaimed?suffix=…`: an admin types the
   last 3–6 characters of the device serial; Loudin live-queries Simkura's
   fleet, subtracts already-claimed ids, and returns up to 25 matches (short
   suffixes return nothing, so the whole pool is never listable).
3. **Claim** — `POST /api/devices/claim {device_id, device_name}`: Loudin
   confirms the device exists upstream (404 if Simkura doesn't know it),
   then assigns it to the caller's company. Claiming an already-claimed
   device is a `409`. Emits the `device.added` outbound webhook.
4. **Push** — credentials and schedules are pushed explicitly (below).
5. **Release** — `POST /api/devices/:id/release` soft-deletes the claim and
   emits `device.removed`. **The hardware is not touched** — the lock keeps
   operating with whatever is installed until physically serviced; the
   device returns to the unclaimed pool for re-claiming.

## Pushing credentials & schedules

Attaching credentials or shifts to a device only marks intent in the
database; the push to hardware is an explicit action (**Update device** in
the UI, `POST /api/devices/:id/push`).

- **Delta push** (default) — sends only what changed: `credentials.remove`
  for each detached credential (PINs via `?type=pin`), `credentials.add`
  for each new one, and — because firmware has no per-shift delete — a
  wholesale schedule rebuild (`schedule.clear` → `shifts.clear` →
  `shifts.add` ×N → `schedule.set`) only when a shift changed, and the
  same wholesale rule for holidays (`holidays.clear` → `holidays.add` ×N)
  only when a holiday changed. Shifts and holidays are pushed on firmware
  slot ids (1..N, assigned per push) — database ids never reach the
  device. A holiday's `access_mode` maps to the v2 `behavior`
  (open → unlocked, locked → locked, lockdown → lockdown).
- **Force rebuild** (`{force: true}`) — wipes everything and re-sends the
  full active state: credentials, shifts + schedule, holidays.
- **Clear** (`POST /api/devices/:id/clear`) — removes all credentials,
  schedules, and holidays from the device; the claim survives.

Before a push, Loudin checks the device's Simkura queue and refuses to
double-queue if a rebuild is already pending on a sleeping device (Simkura
does not dedupe these command types). Each command is an independent HTTP
call — there is no transaction. On a mid-sequence failure the completed
steps are kept and the next push resumes; already-delivered credentials are
never re-sent (firmware has no upsert).

Junction rows carry a three-stage sync trail: `applied_at` (recorded in
Loudin) → `submitted_at` (accepted by Simkura — the row also stores the
`cmd_…` id from the 202 as `command_ref`) → `synced_at` (delivered to
the device: the `command.sent` / `command.acked` event whose `data.commandRef` matches that
id, or the state-sync reconcile seeing the record reach `sent` or `acked`). A `failed`
/ `expired` command clears `submitted_at` so the next push re-sends the row;
the device page shows "Pushed; device confirmation pending" in between.
Detaching a row that has been submitted — delivered or not — always queues
a remove, since the lock has or will get the record. Re-attaching it before
the push simply cancels that removal — the row keeps its stamps and nothing
is re-sent, because the firmware appends duplicates on a repeated
`credentials.add` and a later remove would only delete one copy. The device's own
firmware-reported counts (`fw_credential_count` etc., from state sync)
remain the ground truth for verifying what a lock actually holds.

Ad-hoc commands (`POST /api/devices/:hardware_id/commands`) accept an
allowlisted subset: `lock.unlock`, `lock.set-state` (locked / unlocked /
lockdown / `normal` to clear an override), `lock.configure` (latch
interval, reader technology), and `device.reboot`. Data-record
commands are reserved for the push orchestrator. (v1's inventory request
is gone — record counts arrive with every state sync.)

## Current limitations

- **Holiday custom hours**: the schema's `restricted` access mode (custom
  hours) has no v2 equivalent — the device UI offers open / locked /
  lockdown only, and the push skips a `restricted` row as unmappable.
- **Multi-door devices**: v2 models `doors[]` as first-class; Loudin
  currently mirrors door 1 only.
