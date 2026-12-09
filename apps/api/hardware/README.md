# Hardware

Loudin drives door hardware through **providers** — adapters that translate its
vendor-neutral model (devices, credentials, shifts, holidays, events) to one
vendor's API. Simkura is the reference provider; others plug in without
touching controllers, workers or the database.

*The provider interface is experimental until a second real vendor uses it.*

**Adding a provider → [docs/integrations/adding-a-hardware-provider.md](../../../docs/integrations/adding-a-hardware-provider.md).**

```
hardware/
├── provider.js              # the contract (JSDoc), registry, shape check
├── index.js                 # registers the providers that ship
├── columns.js               # neutral `devices` column vocabulary
├── workers/                 # discovery, state sync, event feed — run over every provider
├── example/adapter.js       # smallest complete adapter (in-memory)
└── simkura/                 # reference provider
    ├── adapter.js           # implements the contract on top of the client
    ├── simkuraClient.js     # HTTP client for the Simkura API
    ├── deviceState.js       # Simkura device resource → `devices` columns
    ├── accessMapping.js     # Loudin credentials/shifts/holidays → Simkura bodies
    ├── integration.js       # descriptor for the platform Integrations UI
    └── config/
```

`devices.provider` says which adapter drives a device (default `simkura`); each
account holds its own credential per provider (`company_provider_keys`). The
`LOUDIN_EXAMPLE_PROVIDER=true` env var registers the example provider for local
experiments.

## Simkura

`simkura/simkuraClient.js` handles device discovery, command routing, and
Simkura-side webhook management. Credentials resolve via the platform-admin
Integrations UI / env vars (`SIMKURA_API_URL`, `SIMKURA_API_KEY`).

Every deployment is an **installer account on the Loudin community instance**
(`https://loudin.simkura.com`, the default for `SIMKURA_API_URL`), so a fork
only supplies an API key. The URL is host-only — the client appends `/api/v2`
and tolerates a pasted trailing `/api`. Set `SIMKURA_API_URL` only to point at a
different instance.

**Events.** By default (`SIMKURA_EVENTS=feed`) the API long-polls Simkura's
event feed (`hardware/workers/eventFeedWorker.js`) and feeds each record through
the same pipeline as webhook deliveries — no public URL, inbound port, signing
secret or registration needed. The cursor is kept in `platform_config`
(`simkura_event_cursor`); a fresh install starts from "now". Use
`SIMKURA_EVENTS=webhook` plus `scripts/register-webhook.js` when you want push
latency and can expose an HTTPS endpoint. Both paths dedupe on the event id.

**Per-customer keys.** Each end-user company can save its own Simkura API key
under Settings → Device access (`/api/workspace/simkura-key`). Door commands for
that company's devices (`unlock`, set-state, configure, push, clear, queue)
use it instead of the platform key, so a customer's access is revocable on its
own. Keys are verified against Simkura on save, stored encrypted (AES-256-GCM,
key derived from `KEY_ENCRYPTION_SECRET`, falling back to `JWT_SECRET`) and
never returned. A company with no key uses the platform key; set
`SIMKURA_REQUIRE_COMPANY_KEYS=true` to refuse instead. Discovery, state sync and
the event feed always use the platform key.

```javascript
const simkura = require('../hardware/simkura');

if (simkura.client.isAvailable()) {
  const device = await simkura.client.getDevice(hardwareDeviceId); // v2 resource, state embedded
  const queued = await simkura.client.unlockDoor(hardwareDeviceId); // 202 → { id: 'cmd_…', status: 'queued', … }
}
```

To evaluate without hardware, use Simkura's public sandbox key
(`SIMKURA_API_KEY=sk_demo_simkura_sandbox` — the `.env.example` default):
read-only, three fixture devices, documented at docs.simkura.com. See the
project README for how to get real hardware and production API access.

## Configuration — platform Integrations UI

The Simkura connection settings (URL, API key, inbound-webhook signing
secret and public URL) resolve through
`services/platform/integrationSettings.js`: a `platform_config` row saved
from the platform-admin **Integrations** tab wins, env vars
are the fallback. Clearing a field in the UI reverts to env. Timeouts and
retry knobs remain env-only.

The fields, status, and connection-test hooks are declared in
`simkura/integration.js`, registered in
`services/platform/integrationRegistry.js` — see
[`docs/integrations/adding-an-integration.md`](../../../docs/integrations/adding-an-integration.md).
