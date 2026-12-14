'use strict';

/**
 * Per-company hardware-provider credentials.
 *
 * An end-user company holds its OWN credential for each hardware provider it
 * uses (company_provider_keys, migrations 095 + 096) — for Simkura, an API
 * key. Everything Loudin does to that company's devices uses it (see
 * ctxFor / forDevice), so each customer's access is revocable on its own.
 * A company without one uses the provider's platform-wide fallback, unless
 * SIMKURA_REQUIRE_COMPANY_KEYS=true (or REQUIRE_COMPANY_KEYS=true for every
 * provider).
 *
 * The credential is an opaque string to Loudin; the provider adapter gives it
 * meaning (hardware/provider.js: credentials.validate / verify / connect).
 *
 * Storage: AES-256-GCM, key derived (HKDF-SHA256) from KEY_ENCRYPTION_SECRET,
 * falling back to JWT_SECRET so nothing extra has to be configured. Set a
 * dedicated KEY_ENCRYPTION_SECRET in production: rotating JWT_SECRET would
 * otherwise make stored keys undecryptable (they would have to be re-entered).
 * The plaintext key is never returned by any API after it is saved.
 */

const crypto = require('crypto');
const db = require('../../database/db');
const providers = require('../../hardware');
const simkuraConfig = require('../../hardware/simkura/config/simkuraConfig');

const VERSION = 'v1';
const DEFAULT_PROVIDER = 'simkura';

function secret() {
  const s = process.env.KEY_ENCRYPTION_SECRET || process.env.JWT_SECRET;
  if (!s) throw new Error('KEY_ENCRYPTION_SECRET (or JWT_SECRET) must be set to store provider credentials');
  return s;
}

function derivedKey() {
  return Buffer.from(
    crypto.hkdfSync('sha256', secret(), 'loudin-simkura-keys', 'company-simkura-api-key', 32)
  );
}

function encrypt(plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', derivedKey(), iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `${VERSION}:${Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64')}`;
}

function decrypt(blob) {
  const [version, b64] = String(blob).split(':');
  if (version !== VERSION || !b64) throw new Error('unrecognised key encoding');
  const raw = Buffer.from(b64, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', derivedKey(), raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
}

function publicRow(row) {
  if (!row) return null;
  return {
    id:           row.id,
    provider:     row.provider,
    label:        row.label,
    last4:        row.secret_last4,
    created_by:   row.created_by ?? null,
    created_at:   row.created_at,
    last_used_at: row.last_used_at ?? null,
  };
}

/** True when accounts must hold their own credential (no platform fallback). */
function required() {
  return simkuraConfig.requireCompanyKeys || process.env.REQUIRE_COMPANY_KEYS === 'true';
}

/** The company's active credential row for a provider (metadata only), or null. */
async function getActive(companyId, provider = DEFAULT_PROVIDER) {
  const { rows } = await db.query(
    `SELECT id, provider, label, secret_last4, created_by, created_at, last_used_at
       FROM company_provider_keys
      WHERE company_id = $1 AND provider = $2 AND revoked_at IS NULL`,
    [companyId, provider]
  );
  return publicRow(rows[0]);
}

/** Format check for a provider's credential; an error message or null. */
function validate(provider, secret) {
  return providers.get(provider).credentials.validate(secret);
}

/**
 * Probe a credential against the provider before storing it.
 * Returns { ok, status?, error? } — never throws.
 */
async function verify(provider, secret) {
  try {
    return await providers.get(provider).credentials.verify(secret);
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * Save (or replace) the company's credential for a provider. The old active
 * one is revoked in the same transaction. Resolves the public row.
 */
async function setKey(companyId, { provider = DEFAULT_PROVIDER, label, apiKey, userId }) {
  const problem = validate(provider, typeof apiKey === 'string' ? apiKey.trim() : apiKey);
  if (problem) {
    const err = new Error(problem);
    err.status = 400;
    throw err;
  }
  const key = apiKey.trim();
  const ciphertext = encrypt(key);
  const last4 = key.slice(-4);

  const tx = await db.getClient();
  try {
    await tx.query('BEGIN');
    await tx.query(
      `UPDATE company_provider_keys SET revoked_at = NOW()
        WHERE company_id = $1 AND provider = $2 AND revoked_at IS NULL`,
      [companyId, provider]
    );
    const { rows } = await tx.query(
      `INSERT INTO company_provider_keys (company_id, provider, label, secret_ciphertext, secret_last4, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, provider, label, secret_last4, created_by, created_at, last_used_at`,
      [companyId, provider, label, ciphertext, last4, userId ?? null]
    );
    await tx.query('COMMIT');
    invalidate(companyId, provider);
    return publicRow(rows[0]);
  } catch (err) {
    try { await tx.query('ROLLBACK'); } catch { /* not in a tx */ }
    throw err;
  } finally {
    tx.release();
  }
}

/** Revoke the company's active credential for a provider. Resolves true when one existed. */
async function revoke(companyId, provider = DEFAULT_PROVIDER) {
  const r = await db.query(
    `UPDATE company_provider_keys SET revoked_at = NOW()
      WHERE company_id = $1 AND provider = $2 AND revoked_at IS NULL`,
    [companyId, provider]
  );
  invalidate(companyId, provider);
  return r.rowCount > 0;
}

// ── Connection resolution ──────────────────────────────────────────────────

// `${provider}:${companyId}` → { keyId, ctx }. One connection object per
// account keeps HTTP keep-alive and retry state; dropped on set/revoke.
const conns = new Map();
const warnedKeys = new Set();
const lastTouched = new Map(); // keyId → ms, to throttle last_used_at writes
const TOUCH_EVERY_MS = 5 * 60 * 1000;

const ckey = (provider, companyId) => `${provider}:${Number(companyId)}`;

function invalidate(companyId, provider = DEFAULT_PROVIDER) {
  conns.delete(ckey(provider, companyId));
}

/** Drop every cached connection (e.g. the instance URL changed); they rebuild on next use. */
function invalidateAll() {
  conns.clear();
}

function touch(keyId) {
  const now = Date.now();
  if (now - (lastTouched.get(keyId) ?? 0) < TOUCH_EVERY_MS) return;
  lastTouched.set(keyId, now);
  db.query(`UPDATE company_provider_keys SET last_used_at = NOW() WHERE id = $1`, [keyId])
    .catch((err) => console.error('[provider-credentials] last_used_at update failed:', err.message));
}

function ctxFromRow(adapter, companyId, row) {
  const k = ckey(adapter.id, companyId);
  const cached = conns.get(k);
  if (cached && cached.keyId === row.id) return cached.ctx;
  let secret;
  try {
    secret = decrypt(row.secret_ciphertext);
  } catch {
    // Wrong/rotated KEY_ENCRYPTION_SECRET (or JWT_SECRET): the stored secret is unreadable.
    const err = new Error(`The stored ${adapter.label} ${adapter.credentials.label} for this company can no longer be read. Re-enter it under Settings → Device access.`);
    err.code = 'COMPANY_KEY_REQUIRED';
    throw err;
  }
  const ctx = adapter.connect(secret);
  conns.set(k, { keyId: row.id, ctx });
  return ctx;
}

/**
 * The connection to use for a company's devices on a provider: its own
 * credential when it has one, else the provider's platform fallback. When
 * accounts are required to hold their own and this one does not, throws
 * err.code = 'COMPANY_KEY_REQUIRED'; when there is nothing to connect with at
 * all, err.code = 'PROVIDER_NOT_CONFIGURED'. `companyId` null (an unclaimed
 * pool device) → the fallback.
 */
async function ctxFor(adapter, companyId) {
  const fallback = () => {
    const ctx = adapter.fallback();
    if (ctx == null) {
      const err = new Error(`${adapter.label} is not configured`);
      err.code = 'PROVIDER_NOT_CONFIGURED';
      throw err;
    }
    return ctx;
  };
  if (companyId == null) return fallback();
  const id = Number(companyId);

  const cached = conns.get(ckey(adapter.id, id));
  if (cached) { touch(cached.keyId); return cached.ctx; }

  const { rows } = await db.query(
    `SELECT id, secret_ciphertext FROM company_provider_keys
      WHERE company_id = $1 AND provider = $2 AND revoked_at IS NULL`,
    [id, adapter.id]
  );
  if (!rows[0]) {
    if (required()) {
      const err = new Error(`This company has no ${adapter.label} ${adapter.credentials.label}. Add one under Settings → Device access.`);
      err.code = 'COMPANY_KEY_REQUIRED';
      throw err;
    }
    return fallback();
  }
  touch(rows[0].id);
  return ctxFromRow(adapter, id, rows[0]);
}

/**
 * Adapter + connection for a `devices` row ({ provider, company_id }).
 * The one call controllers and workers make before talking to hardware.
 */
async function forDevice(device) {
  const adapter = providers.get(device?.provider || DEFAULT_PROVIDER);
  return { adapter, ctx: await ctxFor(adapter, device?.company_id ?? null) };
}

/**
 * Every credential Loudin can talk to hardware with, for the background
 * workers (discovery, state sync, event feed): one source per account
 * credential, plus each provider's platform fallback unless accounts are
 * required to hold their own.
 *
 *   { id: 'simkura/company:7', provider: 'simkura', adapter, companyId: 7, ctx, cursorKey }
 *
 * Providers with nothing configured contribute nothing.
 */
async function listSources() {
  const { rows } = await db.query(
    `SELECT k.id, k.provider, k.company_id, k.secret_ciphertext
       FROM company_provider_keys k
       JOIN companies c ON c.id = k.company_id AND c.deleted_at IS NULL
      WHERE k.revoked_at IS NULL
      ORDER BY k.provider, k.company_id`
  );
  const out = [];
  for (const row of rows) {
    if (!providers.has(row.provider)) continue; // adapter removed — ignore its leftovers
    const adapter = providers.get(row.provider);
    try {
      out.push({
        id: `${row.provider}/company:${row.company_id}`, provider: row.provider, adapter,
        companyId: row.company_id, ctx: ctxFromRow(adapter, row.company_id, row),
        cursorKey: cursorKey(row.provider, row.company_id),
      });
    } catch (err) {
      if (!warnedKeys.has(row.id)) { // once per key, not every reconcile
        warnedKeys.add(row.id);
        console.error(`[provider-credentials] cannot use ${row.provider} credential for company ${row.company_id}:`, err.message);
      }
    }
  }
  if (!required()) {
    for (const adapter of providers.list()) {
      const ctx = adapter.fallback();
      if (ctx != null) {
        out.push({ id: `${adapter.id}/platform`, provider: adapter.id, adapter, companyId: null, ctx, cursorKey: cursorKey(adapter.id, null) });
      }
    }
  }
  return out;
}

/** platform_config key holding a source's event cursor (Simkura's names predate providers and are kept). */
function cursorKey(provider, companyId) {
  const base = provider === 'simkura' ? 'simkura_event_cursor' : `${provider}_event_cursor`;
  return companyId == null ? base : `${base}:${companyId}`;
}

module.exports = {
  DEFAULT_PROVIDER, getActive, setKey, revoke, verify, validate,
  ctxFor, forDevice, listSources, invalidate, invalidateAll, required, cursorKey,
  _internal: { encrypt, decrypt },
};
