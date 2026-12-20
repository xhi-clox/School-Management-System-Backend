-- Finance Phase 5:
--   1. Auditability: FeeRecord.amountSource (manual | override | default)
--   2. Configurable admission-month proration: FeeCategory.prorateOnAdmission +
--      Student.admissionProrationMode
--   3. Database-enforced uniqueness for one-time fees per (student, category)
--      via FeeRecord.oneTimeKey + partial unique index + trigger.
--
-- Safety: this migration fails BEFORE changing anything if it finds duplicate
-- data that would violate a constraint. Resolve the listed duplicates and re-run.

-- ---------------------------------------------------------------------------
-- 0. Pre-checks (dedupe guard)
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  dup_period INT;
  dup_once INT;
  dup_override INT;
  sample TEXT;
BEGIN
  SELECT COUNT(*) INTO dup_period
  FROM (
    SELECT 1
    FROM "FeeRecord"
    GROUP BY "studentId", "categoryId", "billingPeriod"
    HAVING COUNT(*) > 1
  ) d;
  IF dup_period > 0 THEN
    SELECT string_agg(format('%s/%s/%s (x%s)', "studentId", "categoryId", "billingPeriod", n), ', ')
      INTO sample
    FROM (
      SELECT "studentId", "categoryId", "billingPeriod", COUNT(*) AS n
      FROM "FeeRecord"
      GROUP BY 1, 2, 3
      HAVING COUNT(*) > 1
      LIMIT 10
    ) s;
    RAISE EXCEPTION 'Finance migration aborted: % duplicate FeeRecord (student, category, period) group(s) exist: %', dup_period, sample;
  END IF;

  SELECT COUNT(*) INTO dup_once
  FROM (
    SELECT 1
    FROM "FeeRecord" f
    JOIN "FeeCategory" c ON c.id = f."categoryId"
    WHERE c.frequency = 'once'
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
      WHERE c.frequency = 'once'
      GROUP BY 1, 2
      HAVING COUNT(*) > 1
      LIMIT 10
    ) s;
    RAISE EXCEPTION 'Finance migration aborted: % duplicate one-time FeeRecord (student, category) group(s) exist: %. Delete/merge the duplicate one-time charges before migrating.', dup_once, sample;
  END IF;

  SELECT COUNT(*) INTO dup_override
  FROM (
    SELECT 1
    FROM "StudentFeeOverride"
    GROUP BY "studentId", "categoryId", "billingPeriod"
    HAVING COUNT(*) > 1
  ) d;
  IF dup_override > 0 THEN
    SELECT string_agg(format('%s/%s/%s (x%s)', "studentId", "categoryId", COALESCE("billingPeriod", 'standing'), n), ', ')
      INTO sample
    FROM (
      SELECT "studentId", "categoryId", "billingPeriod", COUNT(*) AS n
      FROM "StudentFeeOverride"
      GROUP BY 1, 2, 3
      HAVING COUNT(*) > 1
      LIMIT 10
    ) s;
    RAISE EXCEPTION 'Finance migration aborted: % duplicate StudentFeeOverride group(s) exist: %', dup_override, sample;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 1. Configurable proration + per-student admission policy
-- ---------------------------------------------------------------------------
ALTER TABLE "FeeCategory"
  ADD COLUMN "prorateOnAdmission" BOOLEAN NOT NULL DEFAULT false;

-- Default on for monthly recurring categories, off for one-time/annual/term.
UPDATE "FeeCategory"
SET "prorateOnAdmission" = true
WHERE "frequency" = 'monthly';

ALTER TABLE "Student"
  ADD COLUMN "admissionProrationMode" TEXT NOT NULL DEFAULT 'prorate';

-- ---------------------------------------------------------------------------
-- 2. Amount source on each charge
-- ---------------------------------------------------------------------------
ALTER TABLE "FeeRecord"
  ADD COLUMN "amountSource" TEXT NOT NULL DEFAULT 'manual';

-- Backfill heuristic from existing evidence:
--   - a linked override means the override produced the charge
--   - package charges are standard (default) charges
--   - manual/bulk charges with no assignment, a discount, or a stored manual
--     override reason were manually adjusted; everything else followed the
--     class assignment / automatic policy.
UPDATE "FeeRecord"
SET "amountSource" = CASE
  WHEN "overrideId" IS NOT NULL THEN 'override'
  WHEN "source" = 'package' THEN 'default'
  WHEN "source" NOT IN ('manual', 'bulk_generation') THEN 'default'
  WHEN "assignmentAmount" IS NULL
    OR "discountType" IS NOT NULL
    OR "discountAmount" > 0
    OR "overrideReason" = 'Manual override'
    THEN 'manual'
  ELSE 'default'
END;

CREATE INDEX "FeeRecord_amountSource_idx" ON "FeeRecord"("amountSource");

-- ---------------------------------------------------------------------------
-- 3. One-time fee uniqueness per (student, category)
-- ---------------------------------------------------------------------------
ALTER TABLE "FeeRecord"
  ADD COLUMN "oneTimeKey" TEXT;

UPDATE "FeeRecord" f
SET "oneTimeKey" = f."studentId" || ':' || f."categoryId"
FROM "FeeCategory" c
WHERE c.id = f."categoryId"
  AND c.frequency = 'once';

CREATE OR REPLACE FUNCTION set_fee_record_one_time_key() RETURNS trigger AS $$
DECLARE
  cat_frequency TEXT;
BEGIN
  SELECT frequency INTO cat_frequency FROM "FeeCategory" WHERE id = NEW."categoryId";
  IF cat_frequency = 'once' THEN
    NEW."oneTimeKey" := NEW."studentId" || ':' || NEW."categoryId";
  ELSE
    NEW."oneTimeKey" := NULL;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "FeeRecord_set_one_time_key"
BEFORE INSERT OR UPDATE OF "studentId", "categoryId" ON "FeeRecord"
FOR EACH ROW EXECUTE FUNCTION set_fee_record_one_time_key();

-- Partial unique index: only one-time records have a key; recurring records stay NULL.
CREATE UNIQUE INDEX "FeeRecord_oneTimeKey_key"
  ON "FeeRecord"("oneTimeKey")
  WHERE "oneTimeKey" IS NOT NULL;
