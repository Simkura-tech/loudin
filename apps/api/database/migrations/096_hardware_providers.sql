-- Migration 096: hardware providers.
--
-- Loudin can drive more than one kind of access-control hardware. Each
-- hardware provider is an adapter (apps/api/hardware/<id>/adapter.js, see
-- docs/integrations/adding-a-hardware-provider.md); this migration records
-- which provider owns each device and generalises the per-account
-- credential table beyond Simkura.
--
--   devices.provider              which adapter drives the device
--   company_simkura_keys          -> company_provider_keys, with a `provider`
--                                    column (one ACTIVE secret per company
--                                    per provider)
--   *.simkura_command_id          -> command_ref (the provider's id for a
--                                    queued command; opaque to Loudin)
--
-- Existing rows are all Simkura; the default keeps them that way.

ALTER TABLE devices
    ADD COLUMN IF NOT EXISTS provider VARCHAR(40) NOT NULL DEFAULT 'simkura';

ALTER TABLE company_simkura_keys RENAME TO company_provider_keys;
ALTER TABLE company_provider_keys RENAME COLUMN key_ciphertext TO secret_ciphertext;
ALTER TABLE company_provider_keys RENAME COLUMN key_last4 TO secret_last4;
ALTER TABLE company_provider_keys
    ADD COLUMN IF NOT EXISTS provider VARCHAR(40) NOT NULL DEFAULT 'simkura';

DROP INDEX IF EXISTS company_simkura_keys_one_active;
CREATE UNIQUE INDEX IF NOT EXISTS company_provider_keys_one_active
    ON company_provider_keys (company_id, provider)
    WHERE revoked_at IS NULL;

ALTER TABLE device_credentials RENAME COLUMN simkura_command_id TO command_ref;
ALTER TABLE device_shifts      RENAME COLUMN simkura_command_id TO command_ref;
ALTER TABLE device_holidays    RENAME COLUMN simkura_command_id TO command_ref;
