#!/usr/bin/env node
/**
 * One-shot: register our /api/webhooks/simkura receiver with Simkura's
 * webhook service so device events flow in.
 *
 * Only needed with SIMKURA_EVENTS=webhook. The default (event feed) polls
 * Simkura and needs no public URL or registration.
 *
 * Run from apps/api:
 *   node scripts/register-webhook.js
 *
 * To rotate the HMAC secret on an existing webhook:
 *   node scripts/register-webhook.js --regenerate
 *
 * Configuration (each resolves platform-settings override → env var):
 *   SIMKURA_API_URL              Simkura instance (default https://loudin.simkura.com)
 *   SIMKURA_API_KEY              bearer token
 *   SIMKURA_WEBHOOK_PUBLIC_URL   the URL Simkura will POST to,
 *                                e.g. https://api.example.com/api/webhooks/simkura
 *                                (also settable as "Webhook public URL" on the
 *                                platform-admin Integrations tab)
 *
 * What it does:
 *   1. Looks for an existing Simkura webhook pointing at our URL.
 *   2. If none, creates one (event filters empty → receive every event)
 *      with payloadVersion 'v2' — the versioned camelCase envelope and
 *      timestamp-bound signature the receiver is built for.
 *      If found and --regenerate, rotates the secret.
 *      An existing webhook still on payloadVersion 'v1' is flipped to
 *      'v2' (safe mid-flight: the receiver accepts both shapes/schemes,
 *      and Simkura signs retries by the shape they were enqueued with).
 *   3. Stores the Simkura webhook id in platform_config(simkura_webhook_id),
 *      and — on create/rotate — stores the signing secret in the platform
 *      integration settings ("Webhook signing secret" on the Integrations
 *      tab), where the receiver picks it up immediately. Setting
 *      SIMKURA_WEBHOOK_SECRET in .env still works as the fallback.
 */

require('dotenv').config({ path: require('path').join(__dirname, '../.env') });

const { client } = require('../hardware/simkura');
const { query, pool } = require('../database/db');
const settings = require('../services/platform/integrationSettings');
const args = process.argv.slice(2);
const regenerate = args.includes('--regenerate');

async function setConfig(key, value) {
  await query(
    `INSERT INTO platform_config (key, value, updated_at)
     VALUES ($1, $2, CURRENT_TIMESTAMP)
     ON CONFLICT (key) DO UPDATE
       SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
    [key, value]
  );
}

function printSecret(webhook, secret) {
  console.log('');
  console.log('────────────────────────────────────────────────────────────');
  console.log(`Webhook id : ${webhook.id}`);
  console.log(`URL        : ${webhook.url}`);
  console.log(`Secret     : ${secret}`);
  console.log('────────────────────────────────────────────────────────────');
  console.log('The secret has been stored in the platform integration settings');
  console.log('(Integrations → Simkura) — the receiver uses it');
  console.log('immediately, no restart needed. Optionally also set');
  console.log('SIMKURA_WEBHOOK_SECRET in apps/api/.env as an env fallback.');
  console.log('');
}

(async () => {
  try {
    await settings.init();
    const PUBLIC_URL = settings.get('simkura', 'webhook_public_url');
    if (!PUBLIC_URL) {
      console.error('Webhook public URL is required (the URL Simkura will POST to).');
      console.error('Set it on the Integrations tab or as SIMKURA_WEBHOOK_PUBLIC_URL in .env.');
      process.exit(1);
    }
    if (!client.isAvailable()) {
      console.error('Simkura client not configured — check SIMKURA_API_URL / SIMKURA_API_KEY.');
      process.exit(1);
    }

    // A Simkura webhook belongs to ONE account and sees only that account's
    // devices. This script registers it on the fallback key's account; end
    // users holding their own keys are different accounts and are NOT covered.
    try {
      const { rows } = await require('../database/db').query(
        `SELECT COUNT(*)::int AS n FROM company_provider_keys WHERE provider = 'simkura' AND revoked_at IS NULL`);
      if (rows[0].n > 0) {
        console.warn(`WARNING: ${rows[0].n} end-user account(s) hold their own Simkura key. A webhook registered`);
        console.warn("with the fallback key will NOT deliver those devices' events. Use the event feed");
        console.warn('(SIMKURA_EVENTS=feed, the default), which follows every key.');
        console.warn('');
      }
    } catch { /* table missing on an unmigrated DB — nothing to warn about */ }

    console.log(`Looking up existing webhooks for URL ${PUBLIC_URL}…`);
    let list;
    try {
      list = await client.listWebhooks();
    } catch (err) {
      const status = err.response?.status;
      if (status === 401 || status === 403) {
        console.error('Simkura rejected the API key (HTTP ' + status + '). Check SIMKURA_API_KEY.');
      } else {
        console.error('Failed to list webhooks:', err.message);
      }
      process.exit(1);
    }

    const existing = list.find((w) => w.url === PUBLIC_URL);

    // Cutover: flip a pre-v2 registration to the v2 delivery contract.
    // Idempotent, and safe while v1 retries are still in flight — the
    // receiver verifies and parses both shapes.
    if (existing && existing.payloadVersion !== 'v2') {
      console.log(`Webhook #${existing.id} is on payloadVersion '${existing.payloadVersion ?? 'v1'}' — switching to 'v2'…`);
      await client.updateWebhook(existing.id, { payloadVersion: 'v2' });
      console.log('Switched to the v2 envelope + timestamp-bound signature.');
    }

    if (existing && !regenerate) {
      console.log(`Already registered as webhook #${existing.id} (active=${existing.active}).`);
      await setConfig('simkura_webhook_id', String(existing.id));
      console.log('Stored simkura_webhook_id in platform_config.');
      console.log('');
      console.log('NOTE: the secret is only shown when first created. If no');
      console.log('secret is configured (Integrations tab or SIMKURA_WEBHOOK_SECRET),');
      console.log('rerun with --regenerate.');
      return;
    }

    // Both calls resolve to { webhook, secret }. A rotate may answer with the
    // secret alone, so fall back to the webhook we already looked up.
    let result;
    if (existing && regenerate) {
      console.log(`Rotating secret on webhook #${existing.id}…`);
      result = await client.regenerateWebhookSecret(existing.id);
    } else {
      console.log('Creating new webhook…');
      result = await client.createWebhook({
        name: 'Loudin receiver',
        url: PUBLIC_URL,
        payloadVersion: 'v2',     // versioned envelope + timestamp-bound signature
        eventTypes: [],           // empty = subscribe to all
        eventCategories: [],
        deviceIds: [],
        active: true,
        retryOnFailure: true,
        maxRetries: 3,
        timeoutMs: 10000,
        description: 'Loudin device event receiver',
      });
    }
    const webhook = result?.webhook ?? existing ?? null;
    const secret  = result?.secret ?? null;

    if (!webhook?.id) {
      console.error('Simkura did not return a webhook id. Raw response:', result);
      process.exit(1);
    }
    if (!secret) {
      console.error('Simkura did not return a secret. Cannot continue — verify with Simkura support.');
      process.exit(1);
    }

    await setConfig('simkura_webhook_id', String(webhook.id));
    console.log('Stored simkura_webhook_id in platform_config.');

    // Persist the signing secret where the receiver resolves it (platform
    // integration settings) so verification works from this moment.
    await settings.set('simkura', { webhook_secret: secret });
    printSecret(webhook, secret);
  } finally {
    await pool.end();
  }
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
