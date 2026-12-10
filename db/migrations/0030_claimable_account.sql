-- Holds the account that receives tips to a member without a wallet: a configurable account whose sole
-- owner is a key that Tipbot keeps, until the member claims it through Tempo ID. The claim keeps the
-- key as Tipbot's access key, and moves the account to the member's passkey.
CREATE TABLE "claimable_account" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "provider_identity_id" TEXT NOT NULL REFERENCES "provider_identity" ("id") ON DELETE CASCADE,
  "account_id" TEXT NOT NULL UNIQUE REFERENCES "account" ("id") ON DELETE CASCADE,
  "chain_id" INTEGER NOT NULL,
  "config" TEXT NOT NULL,
  "key_address" TEXT NOT NULL,
  "key_ciphertext" TEXT NOT NULL,
  "claimed_at" TEXT,
  "created_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("provider_identity_id", "chain_id")
);

-- The device code of a connect link's claim, encrypted, which Tipbot polls while the member approves
-- the claim on Tempo ID's page.
ALTER TABLE "account_link_token" ADD COLUMN "claim_device_code_ciphertext" TEXT;
ALTER TABLE "account_link_token" ADD COLUMN "claim_expires_at" TEXT;
ALTER TABLE "account_link_token" ADD COLUMN "claim_verification_uri" TEXT;
