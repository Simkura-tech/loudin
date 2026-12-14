-- Migration 095: per-company Simkura API keys.
--
-- Each end-user company can hold its OWN Simkura API key. Device commands
-- for that company's doors are sent with it instead of the platform-wide
-- key, so a customer's access is revocable on its own and one leaked or
-- over-scoped key never reaches another customer's doors. A company with no
-- key falls back to the platform key unless SIMKURA_REQUIRE_COMPANY_KEYS=true.
--
-- The key is stored ENCRYPTED (AES-256-GCM, services/tenancy/simkuraKeys.js);
-- only the last four characters are kept in the clear, for display. One
-- ACTIVE key per company: replacing a key revokes the old row (soft revoke,
-- so the history and who-did-what survive).

CREATE TABLE IF NOT EXISTS company_simkura_keys (
    id              SERIAL PRIMARY KEY,
    company_id      INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    label           VARCHAR(120) NOT NULL,
    key_ciphertext  TEXT NOT NULL,
    key_last4       VARCHAR(4) NOT NULL,
    created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_used_at    TIMESTAMPTZ,
    revoked_at      TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS company_simkura_keys_one_active
    ON company_simkura_keys (company_id)
    WHERE revoked_at IS NULL;
