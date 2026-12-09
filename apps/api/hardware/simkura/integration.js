'use strict';

/**
 * Simkura integration descriptor.
 *
 * Registered in services/platform/integrationRegistry.js; the descriptor
 * contract is documented in docs/integrations/adding-an-integration.md.
 * Field values resolve through services/platform/integrationSettings.js
 * (platform_config override → env var → null) — this module only declares
 * the fields and provides status/test/reconfigure hooks.
 *
 * The simkura module is required lazily (inside the hooks, not at module
 * top) so loading the registry never pulls in the client/config chain
 * mid-load — simkuraConfig itself resolves through integrationSettings,
 * which lazily requires the registry.
 */

function simkura() {
  return require('./index');
}

function feedWorker() {
  return require('../workers/eventFeedWorker');
}

function setting(field) {
  return require('../../services/platform/integrationSettings').get('simkura', field);
}

/** "12s ago" / "4m ago" / "3h ago" / "2d ago". */
function ago(iso) {
  if (!iso) return 'never';
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 90) return `${s}s ago`;
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  if (s < 129600) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

module.exports = {
  name: 'simkura',
  label: 'Simkura (devices)',
  description:
    'Loudin sends door commands and reads device state through Simkura\'s REST API, ' +
    'authenticated with an API key. Each deployment is an installer account on a ' +
    'Simkura instance (default: the Loudin community instance), and each customer ' +
    'workspace can add its own key under Settings → Device access. ' +
    'Device events come back by feed or webhook — see below.',
  docsUrl: 'https://docs.simkura.com',

  fields: [
    {
      field: 'api_url', secret: false, env: ['SIMKURA_API_URL', 'SIMKURA_CORE_URL'],
      label: 'Instance URL', placeholder: 'https://loudin.simkura.com',
      help: 'Host only, no /api suffix. Leave empty to use the Loudin community instance.',
    },
    {
      field: 'api_key', secret: true, env: ['SIMKURA_API_KEY', 'SIMKURA_CORE_API_KEY'],
      label: 'Fallback API key',
      help: "Real devices are reached with each end user's own key (Accounts → the account). This key is only the fallback for accounts without one — the sandbox key, or a single-tenant install — and is not used at all when SIMKURA_REQUIRE_COMPANY_KEYS=true.",
    },
    {
      field: 'events_mode', secret: false, env: ['SIMKURA_EVENTS'],
      label: 'Device events',
      options: [
        { value: 'feed',    label: 'Event feed — Loudin pulls (recommended)' },
        { value: 'webhook', label: 'Webhook — Simkura pushes' },
      ],
      help: 'How device events reach Loudin. Unset means the feed. Takes effect immediately.',
    },
    {
      field: 'webhook_secret', secret: true, env: ['SIMKURA_WEBHOOK_SECRET'],
      label: 'Webhook signing secret', placeholder: 'whsec_…',
      visibleWhen: { field: 'events_mode', equals: 'webhook' },
      help: 'HMAC secret that proves a delivery really came from Simkura. scripts/register-webhook.js stores it here when it registers or rotates the webhook.',
    },
    {
      field: 'webhook_public_url', secret: false, env: ['SIMKURA_WEBHOOK_PUBLIC_URL'],
      label: 'Webhook public URL', placeholder: 'https://api.example.com/api/webhooks/simkura',
      visibleWhen: { field: 'events_mode', equals: 'webhook' },
      help: 'The publicly reachable HTTPS address Simkura POSTs events to. Used by scripts/register-webhook.js.',
    },
  ],

  /** Static explainer rendered on the integration page. */
  sections: [
    {
      title: 'How device events reach Loudin',
      body:
        'A door reports everything it does — card swipes, lock changes, battery alarms, going ' +
        'offline — to Simkura as events. Loudin receives them one of two ways. Both deliver the ' +
        'same events in the same format through the same pipeline, and they de-duplicate against ' +
        'each other, so switching never loses or doubles anything.',
    },
    {
      title: 'Event feed (pull) — the default',
      body: 'Loudin asks Simkura for new events and remembers where it left off.',
      points: [
        'Needs nothing from you: no public URL, no open port, no secret, no registration. Works on a laptop, behind a firewall, anywhere.',
        'Loudin holds a request open for ~20 seconds and gets events the moment they arrive, so latency is seconds.',
        'Simkura keeps events for 14 days, so Loudin catches up on its own after downtime or a restart.',
        'Best for forks, installers, development and small deployments.',
      ],
    },
    {
      title: 'Webhook (push)',
      body: 'Simkura calls Loudin\'s HTTPS endpoint (/api/webhooks/simkura) as each event happens, signed with a secret.',
      points: [
        'Lowest latency and no polling, but Loudin must be reachable from the internet over HTTPS, and registered once with scripts/register-webhook.js.',
        'If Loudin is unreachable, Simkura retries, then disables the webhook after 10 failed deliveries in a row. Re-enable it to resume.',
        'Best for production deployments that already have a public endpoint.',
      ],
    },
    {
      title: 'Which should I use?',
      body:
        'Start with the feed. Move to a webhook only when you need push delivery and can expose ' +
        'an HTTPS endpoint. Either way, door commands go out over the REST API, and device status ' +
        'is also refreshed from Simkura every ten minutes.',
    },
  ],

  /**
   * Cheap, synchronous. String values (other than `configured`) render as
   * header pills; `notes` render as banners under the header.
   */
  status() {
    const { config } = simkura();
    const configured = config.isConfigured();
    const mode = config.eventsMode;
    const notes = [];

    if (!configured) {
      notes.push({ tone: 'warn', text: 'No API key is configured, so Loudin is not talking to Simkura yet.' });
    } else if (mode === 'feed') {
      const f = feedWorker().getStatus();
      if (!f.running) {
        notes.push({ tone: 'warn', text: 'The event feed is not running. It starts with the API; restart it if this persists.' });
      } else if (f.last_error) {
        notes.push({ tone: 'warn', text: `Event feed error: ${f.last_error} (last successful poll ${ago(f.last_ok_at)}).` });
      } else if (f.last_ok_at) {
        notes.push({
          tone: 'ok',
          text: `Event feed healthy — last poll ${ago(f.last_ok_at)}; ` +
                (f.last_event_at ? `last event ${ago(f.last_event_at)}` : 'no events since the API started') +
                (f.ingested ? ` (${f.ingested} received)` : '') + '.',
        });
      } else {
        notes.push({ tone: 'ok', text: 'Event feed starting — waiting for the first poll.' });
      }
    } else if (!setting('webhook_secret')) {
      notes.push({
        tone: 'warn',
        text: 'Webhook mode needs a signing secret. Until one is set, every delivery is rejected with 401. Run scripts/register-webhook.js, or paste the secret below.',
      });
    } else {
      notes.push({
        tone: setting('webhook_public_url') ? 'ok' : 'warn',
        text: setting('webhook_public_url')
          ? 'Webhook receiver is ready at /api/webhooks/simkura. Simkura pushes events to it.'
          : 'Webhook receiver is ready, but no public URL is recorded here. Set the Webhook public URL so register-webhook.js can register it.',
      });
    }

    return {
      configured,
      events: mode === 'feed' ? 'Events: feed' : 'Events: webhook',
      notes,
    };
  },

  /**
   * Live probe. Reachability + auth via a one-device list call; in feed mode
   * also confirms this Simkura instance serves the event feed (read-only —
   * cursor=latest never consumes anything). Never throws.
   */
  async test() {
    const s = simkura();
    const result = await s.client.ping();
    // ping() reports the unconfigured case via `error` — normalize to the
    // `reason` the UI knows how to phrase.
    if (!result.ok && result.error === 'not_configured') {
      return { ok: false, reason: 'not_configured' };
    }
    if (result.ok && s.config.eventsMode === 'feed') {
      try {
        await s.client.getEvents({ cursor: 'latest', limit: 1 });
        result.feed = { ok: true };
      } catch (err) {
        result.feed = {
          ok: false,
          status: err.response?.status ?? null,
          error: s.upstreamErrorMessage(err, 'Event feed unavailable'),
        };
      }
    }
    return result;
  },

  /**
   * The Simkura singleton snapshots credentials at construction — rebuild it
   * so settings saved from the admin UI take effect without a restart, and
   * start/stop the event feed to match the chosen mode.
   */
  reconfigure() {
    simkura().client.reconfigure();
    // Per-account clients snapshot the instance URL too — rebuild them lazily.
    require('../../services/tenancy/providerCredentials').invalidateAll();
    feedWorker().applyMode();
  },
};
