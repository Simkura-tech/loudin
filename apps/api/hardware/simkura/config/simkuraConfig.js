/**
 * Simkura API configuration.
 *
 * Connection values resolve through the platform integration settings
 * (services/platform/integrationSettings.js): a platform_config row set
 * from the admin UI wins, env vars are the fallback.
 *
 * Auth — static API key sent as a Bearer token:
 *   api_key / SIMKURA_API_KEY (alias SIMKURA_CORE_API_KEY)
 *
 * Other:
 *   api_url / SIMKURA_API_URL (alias SIMKURA_CORE_URL)
 *                        default https://loudin.simkura.com
 *   SIMKURA_API_TIMEOUT  Request timeout in ms (default 10000, env-only)
 *   events_mode / SIMKURA_EVENTS  'feed' (default) | 'webhook' — how device events
 *                        arrive. 'feed' polls GET /v2/events (no public URL
 *                        needed); 'webhook' relies on the inbound receiver
 *                        registered by scripts/register-webhook.js.
 *   SIMKURA_REQUIRE_COMPANY_KEYS  'true' → commands for a company with no
 *                        key of its own are refused instead of falling back
 *                        to the platform key.
 *
 * NOTE: properties are getters so they always reflect the current settings
 * cache — but SimkuraClient snapshots them at construction. After changing
 * settings at runtime, call client.reconfigure() (the integrations
 * controller does this on save).
 */

const settings = require('../../../services/platform/integrationSettings');

// Every fork is an installer account on the Loudin community instance, so a
// fork only has to supply an API key. Set api_url / SIMKURA_API_URL to use
// a different instance (an OEM's own, for example).
const DEFAULT_API_URL = 'https://loudin.simkura.com';

const config = {
  get apiUrl() { return settings.get('simkura', 'api_url') || DEFAULT_API_URL; },
  get apiKey() { return settings.get('simkura', 'api_key'); },

  /** 'feed' (default) | 'webhook' — Integrations tab override, then SIMKURA_EVENTS. */
  get eventsMode() {
    return String(settings.get('simkura', 'events_mode') || '').trim().toLowerCase() === 'webhook'
      ? 'webhook' : 'feed';
  },

  get requireCompanyKeys() {
    return String(process.env.SIMKURA_REQUIRE_COMPANY_KEYS || '').trim().toLowerCase() === 'true';
  },

  get timeout() {
    return parseInt(
      process.env.SIMKURA_API_TIMEOUT
        || process.env.SIMKURA_CORE_TIMEOUT,
      10,
    ) || 10000;
  },

  /** True when enough credentials exist to make requests. */
  isConfigured() {
    return !!(this.apiUrl && this.apiKey);
  },

  /** Throws if the minimum required config is absent. */
  validate() {
    if (!this.apiUrl) {
      throw new Error('Simkura: SIMKURA_API_URL is not set');
    }
    if (!this.apiKey) {
      throw new Error('Simkura: SIMKURA_API_KEY is not set');
    }
    return true;
  },
};

config.DEFAULT_API_URL = DEFAULT_API_URL;

module.exports = config;
