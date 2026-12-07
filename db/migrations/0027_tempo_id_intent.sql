-- Store what each Tempo ID sign-in does on its callback, keyed by its session ID. A cookie cannot
-- hold it: a payment confirmation token for many recipients exceeds the 4 KB cookie limit.
CREATE TABLE "tempo_id_intent" (
  "session_id" TEXT PRIMARY KEY,
  "intent" TEXT NOT NULL,
  "expires_at" TEXT NOT NULL,
  "created_at" TEXT NOT NULL
);
