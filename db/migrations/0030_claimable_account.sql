-- Holds the account that receives tips to a member without a wallet: a configurable account whose sole
-- owner is a key that Tipbot keeps, until the member claims it through Tempo ID. The claim keeps the
-- key as Tipbot's access key, and moves the account to the member's passkey. An account that nobody
-- claims by `expires_at`, the expiry of its tips' pending-tip window, refunds its tips to their
-- senders, and one whose member connects another wallet forwards its balance there: both sweep it,
-- which closes it. A sweep waits a minute since `tipped_at`, the start of its latest tip, so that
-- tip's row is there to see, and the cron tries an account again no sooner than 10 minutes since
-- `sweep_attempted_at`, so accounts it cannot sweep yet don't hold up the rest.
CREATE TABLE "claimable_account" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "provider_identity_id" TEXT NOT NULL REFERENCES "provider_identity" ("id") ON DELETE CASCADE,
  "account_id" TEXT NOT NULL REFERENCES "account" ("id") ON DELETE CASCADE,
  "chain_id" INTEGER NOT NULL,
  "config" TEXT NOT NULL,
  "key_address" TEXT NOT NULL,
  "key_ciphertext" TEXT NOT NULL,
  "claimed_at" TEXT,
  "expires_at" TEXT NOT NULL,
  "tipped_at" TEXT NOT NULL,
  "sweep_attempted_at" TEXT,
  "swept_at" TEXT,
  "sweep_kind" TEXT CHECK ("sweep_kind" IN ('forward', 'refund')),
  "sweep_transaction_hash" TEXT,
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- An identity has one account on a chain that is open or claimed, and a swept one makes room for another.
CREATE UNIQUE INDEX "claimable_account_provider_identity_chain"
  ON "claimable_account" ("provider_identity_id", "chain_id")
  WHERE "swept_at" IS NULL;

CREATE INDEX "claimable_account_expires_at"
  ON "claimable_account" ("expires_at")
  WHERE "claimed_at" IS NULL AND "swept_at" IS NULL;

-- The claim of a connect link: the claimable account it claims, on that account's chain, and its
-- device code, encrypted, which Tipbot polls no faster than `claim_interval` seconds since
-- `claim_polled_at` while the member approves the claim on Tempo ID's page.
ALTER TABLE "account_link_token" ADD COLUMN "claimable_account_id" TEXT REFERENCES "claimable_account" ("id") ON DELETE SET NULL;
ALTER TABLE "account_link_token" ADD COLUMN "claim_device_code_ciphertext" TEXT;
ALTER TABLE "account_link_token" ADD COLUMN "claim_expires_at" TEXT;
ALTER TABLE "account_link_token" ADD COLUMN "claim_interval" INTEGER;
ALTER TABLE "account_link_token" ADD COLUMN "claim_polled_at" TEXT;
ALTER TABLE "account_link_token" ADD COLUMN "claim_verification_uri" TEXT;
