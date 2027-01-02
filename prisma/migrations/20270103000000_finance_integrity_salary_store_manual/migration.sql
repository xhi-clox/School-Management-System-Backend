-- Salary payroll period (for one-salary-per-person-per-month enforcement).
-- salaryYear/salaryMonth are backfilled for every existing row; periodKey is
-- left NULL on legacy rows so the unique index only blocks new duplicates and
-- the migration cannot fail on duplicate salaries already present in the DB.
ALTER TABLE "TeacherSalary"
  ADD COLUMN "salaryYear" INTEGER,
  ADD COLUMN "salaryMonth" INTEGER,
  ADD COLUMN "periodKey" TEXT;

ALTER TABLE "StaffSalary"
  ADD COLUMN "salaryYear" INTEGER,
  ADD COLUMN "salaryMonth" INTEGER,
  ADD COLUMN "periodKey" TEXT;

-- Prisma stores DateTime as UTC in a timestamp-without-timezone column, so
-- convert UTC -> Dhaka wall clock before extracting the payroll month.
UPDATE "TeacherSalary"
SET
  "salaryYear" = EXTRACT(YEAR FROM (("paymentDate" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Dhaka'))::int,
  "salaryMonth" = EXTRACT(MONTH FROM (("paymentDate" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Dhaka'))::int;

UPDATE "StaffSalary"
SET
  "salaryYear" = EXTRACT(YEAR FROM (("paymentDate" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Dhaka'))::int,
  "salaryMonth" = EXTRACT(MONTH FROM (("paymentDate" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Dhaka'))::int;

CREATE UNIQUE INDEX "TeacherSalary_teacherId_periodKey_key"
  ON "TeacherSalary"("teacherId", "periodKey");

CREATE UNIQUE INDEX "StaffSalary_staffId_periodKey_key"
  ON "StaffSalary"("staffId", "periodKey");

-- Snapshot each store sale item's cost so later product price edits cannot
-- rewrite historical profit. Existing rows are backfilled from the latest
-- purchase on/before the sale date, falling back to the product's current
-- purchase price when no purchase history exists.
ALTER TABLE "SaleItem" ADD COLUMN "purchaseCost" DECIMAL(65,30);

UPDATE "SaleItem" si
SET "purchaseCost" = COALESCE(
  (
    SELECT pi."price"
    FROM "PurchaseItem" pi
    JOIN "Purchase" pu ON pu."id" = pi."purchaseId"
    WHERE pi."productId" = si."productId"
      AND pu."purchaseDate" <= COALESCE(
        (SELECT s."saleDate" FROM "Sale" s WHERE s."id" = si."saleId"),
        CURRENT_TIMESTAMP
      )
    ORDER BY pu."purchaseDate" DESC, pi."createdAt" DESC
    LIMIT 1
  ),
  (SELECT pr."purchasePrice" FROM "Product" pr WHERE pr."id" = si."productId")
);

-- Unpaid store sales were previously booked as income. Soft-void those income
-- rows so they stop counting; marking the sale paid later books them again.
UPDATE "LedgerEntry" l
SET "reversedAt" = CURRENT_TIMESTAMP
WHERE l."type" = 'income'
  AND l."category" = 'store_sale'
  AND l."reversedAt" IS NULL
  AND EXISTS (
    SELECT 1 FROM "Sale" s
    WHERE s."id" = l."referenceInvoice"
      AND LOWER(COALESCE(s."paymentStatus", '')) <> 'paid'
  );

-- Manual ledger entries: notes, manual marker and idempotency key.
ALTER TABLE "LedgerEntry"
  ADD COLUMN "notes" TEXT,
  ADD COLUMN "isManual" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "idempotencyKey" TEXT;

CREATE UNIQUE INDEX "LedgerEntry_idempotencyKey_key"
  ON "LedgerEntry"("idempotencyKey");
