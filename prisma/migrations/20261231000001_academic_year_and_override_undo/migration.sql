ALTER TABLE "Institute"
ADD COLUMN "academicYearStartMonth" INTEGER NOT NULL DEFAULT 7;

ALTER TABLE "StudentAcademicRecord"
ADD COLUMN "closedFeeOverrideIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

ALTER TABLE "StudentAcademicRecord"
ADD COLUMN "feeOverridesClosedUntil" TIMESTAMP(3);
