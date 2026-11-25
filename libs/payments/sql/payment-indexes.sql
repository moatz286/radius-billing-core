-- Raw-SQL extras for the payment tables (Prisma cannot declare partial indexes).
-- Include in the migration that creates PaymentReceipt.
--
-- A Trx. ID and a receipt file may each back only one live payment. A REJECTED
-- receipt no longer counts, so the customer can correct it and upload again.
CREATE UNIQUE INDEX IF NOT EXISTS "PaymentReceipt_trx_live_key"
  ON "PaymentReceipt" ("tenantId", "claimedTrxId")
  WHERE "decision" <> 'REJECTED';

CREATE UNIQUE INDEX IF NOT EXISTS "PaymentReceipt_sha256_live_key"
  ON "PaymentReceipt" ("tenantId", "sha256")
  WHERE "decision" <> 'REJECTED';
