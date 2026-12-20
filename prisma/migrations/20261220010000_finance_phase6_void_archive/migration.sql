-- Finance Phase 6:
--   1. Void/archive instead of hard delete: FeeRecord.voidedAt / voidedBy / voidReason
--      (status already supports free text; 'voided' is now a first-class value).
--   2. Partial unique indexes that ignore voided records, so a voided charge never
--      blocks re-billing the same student/category/period (or one-time category).
--
-- Pre-checks abort BEFORE changing anything if non-voided duplicates exist.
-- A full pre-migration backup was taken before this migration was applied.

-- ---------------------------------------------------------------------------
-- 0. Pre-checks (dedupe guard for active records)
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  dup_period INT;
  dup_once INT;
  sample TEXT;
BEGIN
  SELECT COUNT(*) INTO dup_period
  FROM (
    SELECT 1
    FROM "FeeRecord"
    WHERE "status" <> 'voided'
    GROUP BY "studentId", "categoryId", "billingPeriod"
    HAVING COUNT(*) > 1
  ) d;
  IF dup_period > 0 THEN
    SELECT string_agg(format('%s/%s/%s (x%s)', "studentId", "categoryId", "billingPeriod", n), ', ')
      INTO sample
    FROM (
      SELECT "studentId", "categoryId", "billingPeriod", COUNT(*) AS n
      FROM "FeeRecord"
      WHERE "status" <> 'voided'
      GROUP BY 1, 2, 3
      HAVING COUNT(*) > 1
      LIMIT 10
    ) s;
    RAISE EXCEPTION 'Finance Phase 6 aborted: % duplicate non-voided FeeRecord (student, category, period) group(s) exist: %', dup_period, sample;
  END IF;

  SELECT COUNT(*) INTO dup_once
  FROM (
    SELECT 1
    FROM "FeeRecord" f
    JOIN "FeeCategory" c ON c.id = f."categoryId"
    WHERE c.frequency = 'once' AND f."status" <> 'voided'
    GROUP BY f."studentId", f."categoryId"
    HAVING COUNT(*) > 1
  ) d;
  IF dup_once > 0 THEN
    SELECT string_agg(format('%s/%s (x%s)', "studentId", "categoryId", n), ', ')
      INTO sample
    FROM (
      SELECT f."studentId", f."categoryId", COUNT(*) AS n
      FROM "FeeRecord" f
      JOIN "FeeCategory" c ON c.id = f."categoryId"
      WHERE c.frequency = 'once' AND f."status" <> 'voided'
      GROUP BY 1, 2
      HAVING COUNT(*) > 1
      LIMIT 10
    ) s;
    RAISE EXCEPTION 'Finance Phase 6 aborted: % duplicate active one-time FeeRecord (student, category) group(s) exist: %', dup_once, sample;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 1. Void/archive metadata
-- ---------------------------------------------------------------------------
ALTER TABLE "FeeRecord"
  ADD COLUMN "voidedAt" TIMESTAMP(3),
  ADD COLUMN "voidedBy" TEXT,
  ADD COLUMN "voidReason" TEXT;

-- ---------------------------------------------------------------------------
-- 2. Partial unique indexes that ignore voided records
-- ---------------------------------------------------------------------------
DROP INDEX IF EXISTS "FeeRecord_studentId_categoryId_billingPeriod_key";
CREATE UNIQUE INDEX "FeeRecord_studentId_categoryId_billingPeriod_key"
  ON "FeeRecord"("studentId", "categoryId", "billingPeriod")
  WHERE "status" <> 'voided';

DROP INDEX IF EXISTS "FeeRecord_oneTimeKey_key";
CREATE UNIQUE INDEX "FeeRecord_oneTimeKey_key"
  ON "FeeRecord"("oneTimeKey")
  WHERE "oneTimeKey" IS NOT NULL AND "status" <> 'voided';
