# Adding a hardware provider

> **Experimental.** The provider contract has one real implementation (Simkura)
> plus an in-memory example. It will be revised when a second real vendor is
> integrated, so expect breaking changes until this notice is removed.

Loudin drives door hardware through **providers**. A provider is one adapter
file that translates Loudin's vendor-neutral model — devices, doors,
credentials, shifts, holidays, events — to one vendor's API. Simkura is the
reference implementation; a panel from any other vendor plugs in the same way.

You do **not** edit controllers, workers or the database to add a provider.
You write an adapter, register it in one line, and run the conformance tests.

```
apps/api/hardware/
├── provider.js          # the contract (JSDoc), registry, shape check  ← read this first
├── index.js             # boot-time registration (one line per provider)
├── columns.js           # the `devices` column vocabulary an adapter fills in
├── workers/             # discovery, state sync, event feed — run over every provider
├── simkura/adapter.js   # reference implementation (real vendor, async commands)
└── example/adapter.js   # smallest complete adapter (in-memory, always-on panel)
```

## The 30-minute path

1. Copy `hardware/example/` to `hardware/<yourvendor>/`; change `id` and `label`.
2. Replace the in-memory calls with your vendor's API, one section at a time
   (credentials → fleet → commands → access → events).
3. Register it in `hardware/index.js`:
   ```js
   if (!provider.has('acme')) provider.register(require('./acme/adapter'));
   ```
4. Add a harness for it in `test/providerContract.test.js` and make the suite
   pass (`node --test test/providerContract.test.js`). Done means green.
5. Optional: add a settings card (see below).

`provider.register()` validates the adapter's shape and throws at boot with a
list of what is missing, so a half-finished adapter can't ship by accident.

## What Loudin does vs. what your adapter does

Loudin owns **what** and **when**: which credentials are pending, bookkeeping,
retries, permissions, the UI, the audit log. Your adapter owns **how**: every
call to the vendor, its wire format and its firmware quirks. Adapter methods
take a `ctx` first — an opaque connection object you build — and return plain
data. A vendor failure is reported in the return value (or a thrown error with
`.status`), never a crash.

## The contract

The authoritative version, with types, is the JSDoc in `hardware/provider.js`.
In short:

| Section | Methods | Purpose |
|---|---|---|
| `credentials` | `label`, `validate(secret)`, `verify(secret)` | How an **account** authenticates to your vendor. Checked before it is saved; stored encrypted |
| connection | `connect(secret)`, `fallback()` | Build a `ctx` from an account's secret, or from a platform-wide credential (return `null` if you have none) |
| `fleet` | `list(ctx)`, `get(ctx, id)`, `claim(ctx, id)`, `refreshCatalog?` | Discover devices, read live state, take a device into the account |
| `commands` | `run(ctx, id, {name, payload})`, `queue?`, `settle?` | Unlock, set lock state, configure, reboot |
| `access` | `addCredential`, `removeCredential`, `clearCredentials`, `replaceShifts`, `replaceHolidays`, `inFlight?` | Put credentials and schedules on the device |
| `events` | `feed.poll` and/or `webhook.verify` + `webhook.parse` | Get device events (card swipes, door state, battery) into Loudin |

### Devices: `{ device_id, columns }`

`fleet.list` and `fleet.get` return **DeviceFacts**: your id for the device and
a partial `devices` row (`columns`). The `devices` table columns *are* Loudin's
neutral vocabulary — `status` (`online`/`offline`), `door_state`
(`locked`/`unlocked`/`lockdown`), `battery_percent`, `firmware_version`,
`last_seen`, `num_doors`, `device_type`, and the capability tiers. Fill in what
you know; omitted columns are left untouched. Throw an error with
`.status = 404` for a device the connection can't see and `409` from `claim`
when someone else holds it.

`capabilities` / `features` / `supported` declare what the hardware can do
(card formats, reader technologies, schedules…). Loudin's UI hides what a
device does not support.

### Commands: `done` or `queued`

`commands.run` resolves `{ status: 'done' | 'queued', commandRef? }`.

- **`done`** — applied already. An always-on, hard-wired panel will almost
  always answer this. Nothing else is required.
- **`queued`** — accepted but not yet on the device (battery lock, asleep). Return
  the vendor's `commandRef`; Loudin tracks it and marks the work delivered when
  an event `command.sent` / `command.acked` carrying that ref arrives, or when
  your optional `settle()` reports it. Provide `queue()` to show pending
  commands in the UI.

### Access: Loudin sends rows, you send vendor calls

Each `access` method receives Loudin rows (`credentials`, `shifts`, `holidays`
shapes are listed in `provider.js`) and returns `{ ok, steps }` where `steps`
is a list of `{ command, status: 'ok'|'failed'|'skipped', detail? }` shown to
the admin as the push report. Return `skipped: true` for a row you cannot
represent (it is reported, not retried forever). `replaceShifts` and
`replaceHolidays` make the device's tables **exactly** the rows given (`[]`
clears) — if your vendor can diff, do it inside; if it can only replace, that
is the whole method. Return `submitted: [{ junctionId, commandRef? }]` for
every row accepted: with no `commandRef` Loudin marks the row synced at once;
with one it waits for confirmation.

### Events: normalized, deduplicated

Whether pulled (`feed.poll(ctx, cursor, {wait, limit})` — cursor `null` means
"from now") or pushed (`webhook.verify(raw, headers)` then
`webhook.parse(raw, headers)`), produce **NormalizedEvents**:

```js
{ event_type: 'access.granted', device_id: 'abc', event_id: 'evt-123',
  timestamp: '2026-12-09T12:00:00Z', data: { card_number: '1234' }, metadata: {} }
```

Use Loudin's existing dotted types where they apply (`access.granted`,
`access.denied`, `door.opened`, `lock.state_changed`, `device.online`,
`device.offline`, `device.battery_low`, `command.sent`, `command.acked`,
`command.failed`, …) so rules, alerts and the event feed work unchanged.
`event_id` only needs to be unique within your provider — Loudin namespaces it
(`<provider>:<id>`) and deduplicates, so feed and webhook delivery can safely
overlap. Webhooks are received at `POST /api/webhooks/<provider id>`; the raw
body is handed to your `verify`, so check your own signature there.

## Credentials and tenancy

Each end-user account holds its **own** credential per provider
(`company_provider_keys`, managed in **Settings → Device access** and by
platform admins under **Accounts**). Loudin stores it encrypted and never
shows it again; your adapter turns it into a `ctx` with `connect(secret)`. A
platform-wide fallback (`fallback()`, from env or the Integrations page) covers
accounts that have none, unless `REQUIRE_COMPANY_KEYS=true`.

Because a credential reaches only its own account's devices, discovery, state
sync and the event feed run **once per credential**, not once per platform.

## Settings card (optional)

If your provider has platform-level settings (an instance URL, a fallback key,
an events mode), add a descriptor and expose it as `adapter.descriptor`; see
[Adding a platform integration](./adding-an-integration.md).

## Testing

`test/providerContract.test.js` runs one suite against every adapter: shape,
fleet, claim conflict (`409`), commands, every `access` method, and the event
feed. Add a harness giving your adapter, a faked `ctx`, and a device id the
ctx can see. The example adapter's harness is the shortest template.
