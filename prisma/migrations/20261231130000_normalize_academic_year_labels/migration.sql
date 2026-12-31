DO $$
DECLARE
  target_table text;
BEGIN
  FOREACH target_table IN ARRAY ARRAY['Student', 'StudentAcademicRecord', 'Exam', 'Invoice']
  LOOP
    EXECUTE format($query$
      WITH translated AS (
        SELECT
          id,
          translate(btrim("academicYear"), U&'\09E6\09E7\09E8\09E9\09EA\09EB\09EC\09ED\09EE\09EF', '0123456789') AS label
        FROM %I
        WHERE "academicYear" IS NOT NULL
      ),
      matched AS (
        SELECT
          id,
          label,
          regexp_match(label, '^([0-9]{4})[[:space:]]*[-/–][[:space:]]*([0-9]{2}|[0-9]{4})$') AS parts
        FROM translated
      ),
      end_years AS (
        SELECT
          id,
          label,
          parts,
          CASE
            WHEN parts IS NULL THEN NULL::integer
            WHEN length(parts[2]) = 2 THEN
              substring(parts[1], 1, 2)::integer * 100
              + parts[2]::integer
              + CASE
                  WHEN parts[2]::integer <= right(parts[1], 2)::integer THEN 100
                  ELSE 0
                END
            ELSE parts[2]::integer
          END AS end_year
        FROM matched
      ),
      normalized AS (
        SELECT
          id,
          CASE
            WHEN parts IS NOT NULL AND end_year = parts[1]::integer + 1 THEN parts[1]
            ELSE label
          END AS academic_year
        FROM end_years
      )
      UPDATE %I AS target
      SET "academicYear" = normalized.academic_year
      FROM normalized
      WHERE target.id = normalized.id
        AND target."academicYear" IS DISTINCT FROM normalized.academic_year
    $query$, target_table, target_table);
  END LOOP;
END
$$;
