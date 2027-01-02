-- Track overpayments as advance credit (part of a payment not applied to the
-- invoice) and keep a per-student credit balance that future invoices can draw on.
ALTER TABLE "Payment"
ADD COLUMN "creditAmount" DECIMAL(65,30) NOT NULL DEFAULT 0;

CREATE TABLE "StudentCredit" (
  "id" TEXT NOT NULL,
  "studentId" TEXT NOT NULL,
  "balance" DECIMAL(65,30) NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "StudentCredit_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "StudentCredit_studentId_key"
  ON "StudentCredit"("studentId");

ALTER TABLE "StudentCredit"
  ADD CONSTRAINT "StudentCredit_studentId_fkey"
  FOREIGN KEY ("studentId") REFERENCES "Student"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill packageId on admission invoices created before the admission route
-- started recording it. Only one non-voided invoice per student+package is
-- updated (the earliest), so pre-existing duplicates cannot violate the
-- partial unique index on (studentId, packageId) and abort the migration.
WITH candidates AS (
  SELECT
    i."id" AS invoice_id,
    p."id" AS package_id,
    ROW_NUMBER() OVER (
      PARTITION BY i."studentId", p."id"
      ORDER BY i."createdAt", i."id"
    ) AS rn
  FROM "Invoice" i
  JOIN "FeeRecord" fr
    ON fr."id" = i."migrationFeeRecordId"
  JOIN "AdmissionPackage" p
    ON fr."notes" = 'Admission fee for package: ' || p."name"
  WHERE i."type" = 'admission'
    AND i."packageId" IS NULL
    AND COALESCE(i."status", '') <> 'voided'
    AND NOT EXISTS (
      SELECT 1
      FROM "Invoice" other
      WHERE other."studentId" = i."studentId"
        AND other."packageId" = p."id"
        AND COALESCE(other."status", '') <> 'voided'
    )
)
UPDATE "Invoice" i
SET "packageId" = c.package_id
FROM candidates c
WHERE i."id" = c.invoice_id
  AND c.rn = 1;
