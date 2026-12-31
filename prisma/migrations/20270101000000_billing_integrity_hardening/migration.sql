-- Keep package-created invoices identifiable and retry-safe.
ALTER TABLE "Invoice" ADD COLUMN "packageId" TEXT;
CREATE UNIQUE INDEX "Invoice_studentId_packageId_key"
  ON "Invoice" ("studentId", "packageId")
  WHERE "packageId" IS NOT NULL AND COALESCE("status", '') <> 'voided';

-- Admission request keys are stored separately from Student so they are not
-- exposed by student API responses.
CREATE TABLE "AdmissionRequest" (
  "id" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "requestHash" TEXT NOT NULL,
  "studentId" TEXT NOT NULL,
  "feeRecordId" TEXT NOT NULL,
  "invoiceId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AdmissionRequest_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AdmissionRequest_idempotencyKey_key"
  ON "AdmissionRequest" ("idempotencyKey");
CREATE UNIQUE INDEX "AdmissionRequest_studentId_key"
  ON "AdmissionRequest" ("studentId");
ALTER TABLE "AdmissionRequest"
  ADD CONSTRAINT "AdmissionRequest_studentId_fkey"
  FOREIGN KEY ("studentId") REFERENCES "Student"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

-- A Student with finance records must not cascade-delete invoices, payments,
-- or legacy fee history if any caller bypasses the guarded delete endpoint.
ALTER TABLE "Invoice" DROP CONSTRAINT "Invoice_studentId_fkey";
ALTER TABLE "Invoice" ADD CONSTRAINT "Invoice_studentId_fkey"
  FOREIGN KEY ("studentId") REFERENCES "Student"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "FeeRecord" DROP CONSTRAINT "FeeRecord_studentId_fkey";
ALTER TABLE "FeeRecord" ADD CONSTRAINT "FeeRecord_studentId_fkey"
  FOREIGN KEY ("studentId") REFERENCES "Student"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "StudentFee" DROP CONSTRAINT "StudentFee_studentId_fkey";
ALTER TABLE "StudentFee" ADD CONSTRAINT "StudentFee_studentId_fkey"
  FOREIGN KEY ("studentId") REFERENCES "Student"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- Earlier refund handling reversed the original income row but recorded no
-- outflow. Restore the receipt to its original period and add a refund expense
-- dated when the refund was processed. Voids remain reversed and are untouched.
UPDATE "LedgerEntry" income
SET "reversedAt" = NULL,
    "updatedAt" = CURRENT_TIMESTAMP
FROM "Payment" payment
WHERE payment.id = income."paymentId"
  AND payment.status = 'refunded'
  AND income.type = 'income'
  AND income."reversedAt" IS NOT NULL;

INSERT INTO "LedgerEntry" (
  "id", "type", "category", "amount", "referenceInvoice", "paymentId",
  "studentId", "feeRecordId", "feeCategoryId", "billingPeriod",
  "date", "createdAt", "updatedAt", "reversedAt"
)
SELECT
  'refund-' || payment.id,
  'expense',
  'payment_refund',
  payment.amount,
  payment."invoiceId",
  payment.id,
  invoice."studentId",
  income."feeRecordId",
  income."feeCategoryId",
  income."billingPeriod",
  COALESCE(payment."refundedAt", payment."updatedAt", CURRENT_TIMESTAMP),
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP,
  NULL
FROM "Payment" payment
JOIN "Invoice" invoice ON invoice.id = payment."invoiceId"
LEFT JOIN LATERAL (
  SELECT entry."feeRecordId", entry."feeCategoryId", entry."billingPeriod"
  FROM "LedgerEntry" entry
  WHERE entry."paymentId" = payment.id AND entry.type = 'income'
  ORDER BY entry."createdAt", entry.id
  LIMIT 1
) income ON TRUE
WHERE payment.status = 'refunded'
  AND NOT EXISTS (
    SELECT 1
    FROM "LedgerEntry" refund
    WHERE refund."paymentId" = payment.id
      AND refund.type = 'expense'
      AND refund.category = 'payment_refund'
  );
