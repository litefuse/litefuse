-- Run with psql -XqAt -F <tab> -v ON_ERROR_STOP=1. The service's search_path
-- must resolve the same Litefuse schema as the application.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;

-- Include project identities so equally sized but different databases differ.
SELECT 'project', id, org_id FROM projects ORDER BY id COLLATE "C";

-- Compare every application table, including empty tables and Prisma history.
-- Count partitioned parents once; their scans include the child partitions.
SELECT format('SELECT %L, %L, count(*) FROM %I.%I',
              'table', c.relname, n.nspname, c.relname)
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = current_schema()
  AND c.relkind IN ('r', 'p') AND NOT c.relispartition
ORDER BY c.relname COLLATE "C"
\gexec

COMMIT;
