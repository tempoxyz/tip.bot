-- Tipbot posts the receipt once the network accepts a tip's transaction, then records when the
-- transaction lands in a block. Existing confirmed batches already landed.
ALTER TABLE "tip_batch" ADD COLUMN "included_at" TEXT;

UPDATE "tip_batch" SET "included_at" = "updated_at" WHERE "status" = 'confirmed';

-- Lets the inclusion check find accepted batches that have not landed yet.
CREATE INDEX "tip_batch_unincluded_idx" ON "tip_batch" ("updated_at")
WHERE "status" = 'confirmed' AND "included_at" IS NULL;
