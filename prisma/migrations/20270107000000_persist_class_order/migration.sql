ALTER TABLE "SchoolClass"
ADD COLUMN "sortOrder" INTEGER NOT NULL DEFAULT 0;

WITH class_names AS (
  SELECT "name", ROW_NUMBER() OVER (ORDER BY "name" ASC) - 1 AS position
  FROM (SELECT DISTINCT "name" FROM "SchoolClass") AS names
)
UPDATE "SchoolClass" AS school_class
SET "sortOrder" = class_names.position
FROM class_names
WHERE school_class."name" = class_names."name";

CREATE INDEX "SchoolClass_sortOrder_name_section_idx"
ON "SchoolClass"("sortOrder", "name", "section");
