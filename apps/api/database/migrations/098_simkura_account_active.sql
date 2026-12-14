-- Migration 098: remember whether a company's Simkura end-user account is active.
--
-- A company that is suspended, canceled or deleted here has its Simkura account deactivated (its users can no longer sign
-- in there and its API keys stop working); reactivating the company reactivates the account. `active` is the state Simkura
-- was LAST TOLD, so a reconciler can find companies whose state has moved on (including changes made outside the API
-- process, such as the scheduled-cancellation script) and retry any call that failed.

ALTER TABLE company_simkura_accounts
    ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT TRUE;
