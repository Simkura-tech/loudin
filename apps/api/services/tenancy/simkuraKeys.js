'use strict';

/**
 * Per-company Simkura API keys.
 *
 * An end-user company can hold its own Simkura key (migration 095). Device
 * commands for that company's doors are sent with it — see clientFor() —
 * so each customer's access is revocable on its own. A company without a key
 * uses the platform key, unless SIMKURA_REQUIRE_COMPANY_KEYS=true.
 *
 * Storage: AES-256-GCM, key derived (HKDF-SHA256) from KEY_ENCRYPTION_SECRET,
 * falling back to JWT_SECRET so nothing extra has to be configured. Set a
 * dedicated KEY_ENCRYPTION_SECRET in production: rotating JWT_SECRET would
 * otherwise make stored keys undecryptable (they would have to be re-entered).
 * The plaintext key is never returned by any API after it is saved.
 */

const crypto = require('crypto');
const db = require('../../database/db');
const hardware = require('../../hardware/simkura');

const { SimkuraClient } = hardware;

const VERSION = 'v1';
const KEY_PATTERN = /^\S{16,200}$/;

function secret() {
  const s = process.env.KEY_ENCRYPTION_SECRET || process.env.JWT_SECRET;
  if (!s) throw new Error('KEY_ENCRYPTION_SECRET (or JWT_SECRET) must be set to store Simkura keys');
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
    label:        row.label,
    last4:        row.key_last4,
    created_by:   row.created_by ?? null,
    created_at:   row.created_at,
    last_used_at: row.last_used_at ?? null,
  };
}

/** The company's active key row (metadata only), or null. */
async function getActive(companyId) {
  const { rows } = await db.query(
    `SELECT id, label, key_last4, created_by, created_at, last_used_at
       FROM company_simkura_keys
      WHERE company_id = $1 AND revoked_at IS NULL`,
    [companyId]
  );
  return publicRow(rows[0]);
}

/**
 * Probe a key against the configured Simkura instance before storing it.
 * Returns { ok, status?, error? } — never throws.
 */
async function verify(apiKey) {
  const probe = new SimkuraClient({ apiKey });
  if (!probe.isAvailable()) return { ok: false, error: 'Simkura is not configured' };
  return probe.ping();
}

/**
 * Save (or replace) the company's key. The old active key is revoked in the
 * same transaction. Resolves the public row.
 */
async function setKey(companyId, { label, apiKey, userId }) {
  if (typeof apiKey !== 'string' || !KEY_PATTERN.test(apiKey.trim())) {
    const err = new Error('That does not look like a Simkura API key');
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
      `UPDATE company_simkura_keys SET revoked_at = NOW()
        WHERE company_id = $1 AND revoked_at IS NULL`,
      [companyId]
    );
    const { rows } = await tx.query(
      `INSERT INTO company_simkura_keys (company_id, label, key_ciphertext, key_last4, created_by)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, label, key_last4, created_by, created_at, last_used_at`,
      [companyId, label, ciphertext, last4, userId ?? null]
    );
    await tx.query('COMMIT');
    invalidate(companyId);
    return publicRow(rows[0]);
  } catch (err) {
    try { await tx.query('ROLLBACK'); } catch { /* not in a tx */ }
    throw err;
  } finally {
    tx.release();
  }
}

/** Revoke the company's active key. Resolves true when one existed. */
async function revoke(companyId) {
  const r = await db.query(
    `UPDATE company_simkura_keys SET revoked_at = NOW()
      WHERE company_id = $1 AND revoked_at IS NULL`,
    [companyId]
  );
  invalidate(companyId);
  return r.rowCount > 0;
}

// ── Client resolution ──────────────────────────────────────────────────────

// companyId → { keyId, client }. A SimkuraClient per company keeps axios
// connections and the retry interceptor; dropped on set/revoke.
const clients = new Map();
const lastTouched = new Map(); // keyId → ms, to throttle last_used_at writes
const TOUCH_EVERY_MS = 5 * 60 * 1000;

function invalidate(companyId) {
  clients.delete(Number(companyId));
}

function touch(keyId) {
  const now = Date.now();
  if (now - (lastTouched.get(keyId) || 0) < TOUCH_EVERY_MS) return;
  lastTouched.set(keyId, now);
  db.query(`UPDATE company_simkura_keys SET last_used_at = NOW() WHERE id = $1`, [keyId])
    .catch((err) => console.error('[simkura-keys] last_used_at update failed:', err.message));
}

function clientFromRow(companyId, row) {
  const cached = clients.get(companyId);
  if (cached && cached.keyId === row.id) return cached.client;
  const client = new SimkuraClient({ apiKey: decrypt(row.key_ciphertext) });
  clients.set(companyId, { keyId: row.id, client });
  return client;
}

/**
 * The Simkura client to use for a company's devices: its own key when it has
 * one, else the platform client. With SIMKURA_REQUIRE_COMPANY_KEYS=true a
 * company without a key is refused (err.code = 'COMPANY_KEY_REQUIRED').
 * `companyId` null/undefined (an unclaimed pool device) → platform client.
 */
async function clientFor(companyId) {
  if (companyId == null) return hardware.client;
  const id = Number(companyId);

  const cached = clients.get(id);
  if (cached) { touch(cached.keyId); return cached.client; }

  const { rows } = await db.query(
    `SELECT id, key_ciphertext FROM company_simkura_keys
      WHERE company_id = $1 AND revoked_at IS NULL`,
    [id]
  );
  if (!rows[0]) {
    if (hardware.config.requireCompanyKeys) {
      const err = new Error('This company has no Simkura API key. Add one under Settings → Device access.');
      err.code = 'COMPANY_KEY_REQUIRED';
      throw err;
    }
    return hardware.client;
  }
  touch(rows[0].id);
  return clientFromRow(id, rows[0]);
}

/**
 * Every credential Loudin can talk to Simkura with, for the background
 * workers (discovery, state sync, event feed). Under Simkura's account tree a
 * key reaches only its own end user's devices, so the fleet is the union of
 * one source per end-user key:
 *
 *   { id: 'company:7', companyId: 7, client }
 *
 * plus, unless SIMKURA_REQUIRE_COMPANY_KEYS=true, the platform key as
 * { id: 'platform', companyId: null, client } — the sandbox, a single-tenant
 * install, or the unclaimed pool. Only configured clients are returned.
 */
async function listSources() {
  const { rows } = await db.query(
    `SELECT k.id, k.company_id, k.key_ciphertext
       FROM company_simkura_keys k
       JOIN companies c ON c.id = k.company_id AND c.deleted_at IS NULL
      WHERE k.revoked_at IS NULL
      ORDER BY k.company_id`
  );
  const out = [];
  for (const row of rows) {
    try {
      out.push({ id: `company:${row.company_id}`, companyId: row.company_id, client: clientFromRow(row.company_id, row) });
    } catch (err) {
      console.error(`[simkura-keys] cannot use key for company ${row.company_id}:`, err.message);
    }
  }
  if (!hardware.config.requireCompanyKeys && hardware.client.isAvailable()) {
    out.push({ id: 'platform', companyId: null, client: hardware.client });
  }
  return out;
}

module.exports = {
  getActive, setKey, revoke, verify, clientFor, listSources, invalidate,
  _internal: { encrypt, decrypt, KEY_PATTERN },
};
