-- Missing evidence ONLY. No column or RLS checks are repeated.
-- In Replit Production SQL console keep editing OFF. Replace the role-name
-- placeholder below with the CONFIRMED deployed application's existing DB role.
-- Do not substitute the console owner role unless confirmed to be the runtime role.
BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '10s';

SELECT c.relname AS table_name, x.conname, pg_get_constraintdef(x.oid) AS definition
FROM pg_constraint x JOIN pg_class c ON c.oid=x.conrelid
JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE n.nspname='public' AND c.relname IN
 ('users','tickets','ticket_events','ticket_comments','ticket_attachments','submission_receipts')
ORDER BY c.relname,x.conname;

SELECT c.relname AS table_name,t.tgname,t.tgenabled,
 pg_get_triggerdef(t.oid) AS trigger_definition,
 pg_get_functiondef(t.tgfoid) AS trigger_function_definition
FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE n.nspname='public' AND NOT t.tgisinternal AND c.relname IN
 ('users','tickets','ticket_events','ticket_comments','ticket_attachments','submission_receipts','sessions')
ORDER BY c.relname,t.tgname;

WITH supplied AS (SELECT 'REPLACE_WITH_CONFIRMED_RUNTIME_ROLE'::text AS role_name),
 runtime AS (SELECT supplied.role_name,r.oid FROM supplied LEFT JOIN pg_roles r ON r.rolname=supplied.role_name)
SELECT runtime.role_name AS inspected_runtime_role,runtime.oid IS NOT NULL AS role_exists,
 c.relname AS relation_name,c.relkind,
 CASE WHEN c.relkind='S' THEN has_sequence_privilege(runtime.oid,c.oid,'USAGE') END AS sequence_usage,
 CASE WHEN c.relkind IN ('r','p') THEN has_table_privilege(runtime.oid,c.oid,'SELECT') END AS table_select,
 CASE WHEN c.relkind IN ('r','p') THEN has_table_privilege(runtime.oid,c.oid,'INSERT') END AS table_insert,
 CASE WHEN c.relkind IN ('r','p') THEN has_table_privilege(runtime.oid,c.oid,'UPDATE') END AS table_update
FROM runtime CROSS JOIN pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE n.nspname='public' AND c.relname IN
 ('users','tickets','ticket_events','ticket_comments','ticket_attachments','submission_receipts',
 'sessions','sso_identities','login_attempts','users_id_seq','tickets_id_seq','ticket_events_id_seq','ticket_comments_id_seq')
ORDER BY c.relname;
COMMIT;
