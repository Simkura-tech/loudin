-- Migration 097: end users provisioned on Simkura automatically.
--
-- When this deployment is connected to Simkura as an installer (Integrations -> Simkura -> Connect), each new end-user
-- company gets a matching end-user account on Simkura, its own API key (stored in company_provider_keys, migrations 095/096)
-- and, when a public webhook URL is configured, its own webhook.
--
--   company_simkura_accounts   which Simkura end-user account a company is. One per company.
--   company_simkura_webhooks   the webhook registered for that account, with its signing secret ENCRYPTED. A webhook
--                              belongs to one Simkura account and each has its own secret, so the receiver looks the
--                              secret up by the X-Webhook-ID header instead of using one global secret.

CREATE TABLE IF NOT EXISTS company_simkura_accounts (
    company_id          INTEGER PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
    simkura_account_id  TEXT NOT NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS company_simkura_webhooks (
    id                  SERIAL PRIMARY KEY,
    company_id          INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    simkura_webhook_id  TEXT NOT NULL,
    url                 TEXT NOT NULL,
    secret_ciphertext   TEXT NOT NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    revoked_at          TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS company_simkura_webhooks_wid
    ON company_simkura_webhooks (simkura_webhook_id);
CREATE UNIQUE INDEX IF NOT EXISTS company_simkura_webhooks_one_active
    ON company_simkura_webhooks (company_id)
    WHERE revoked_at IS NULL;
