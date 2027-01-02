-- Create-and-collect: additive columns and idempotency table only.
-- Existing rows keep NULL batchId/collectionId and are not rewritten.
ALTER TABLE "FeeRecord" ADD COLUMN "batchId" TEXT;
CREATE INDEX "FeeRecord_batchId_idx" ON "FeeRecord"("batchId");

ALTER TABLE "Payment" ADD COLUMN "collectionId" TEXT;
CREATE INDEX "Payment_collectionId_idx" ON "Payment"("collectionId");

CREATE TABLE "FeeCollection" (
  "id" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "requestHash" TEXT NOT NULL,
  "studentId" TEXT NOT NULL,
  "batchId" TEXT NOT NULL,
  "totalAmount" DECIMAL(65,30) NOT NULL,
  "response" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "FeeCollection_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "FeeCollection_idempotencyKey_key" ON "FeeCollection"("idempotencyKey");
CREATE INDEX "FeeCollection_studentId_idx" ON "FeeCollection"("studentId");
CREATE INDEX "FeeCollection_batchId_idx" ON "FeeCollection"("batchId");
