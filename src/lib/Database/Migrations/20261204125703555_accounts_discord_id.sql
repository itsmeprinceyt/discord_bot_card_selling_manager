-- ============================================================================
-- Migration: accounts.discord_id (optional account user ID)
-- ----------------------------------------------------------------------------
-- Stores the Discord user ID that belongs to this game account. Optional:
-- NULL means "not set" and disables the own-user-ID warnings on order entry.
--
-- The UI labels this field "User ID". The column is named discord_id because
-- accounts.user_id is already the auth/ownership FK to users(id).
--
-- No index is added: the column is only selected for display/comparison and
-- is never used in a WHERE/ORDER BY. The existing uq_accounts_user_name index
-- still covers the account-list query.
-- ============================================================================
ALTER TABLE accounts
ADD COLUMN discord_id VARCHAR(64) DEFAULT NULL
AFTER name;