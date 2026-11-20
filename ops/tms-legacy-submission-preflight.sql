-- READ ONLY. Run in the verified Replit Production SQL console with editing OFF.
-- Returns schema/security metadata only; no employee or ticket records.
BEGIN TRANSACTION READ ONLY;

SELECT current_database() AS database_name, current_user AS inspected_role,
       current_schema() AS schema_name, current_setting('transaction_read_only') AS read_only;

WITH expected(name) AS (VALUES ('users'), ('tickets'), ('ticket_events'),
  ('ticket_comments'), ('ticket_attachments'), ('submission_receipts'),
  ('sessions'), ('sso_identities'), ('login_attempts'))
SELECT e.name AS table_name, c.oid IS NOT NULL AS present, c.relpersistence,
       has_table_privilege(current_user,c.oid,'SELECT') AS can_select,
       has_table_privilege(current_user,c.oid,'INSERT') AS can_insert,
       has_table_privilege(current_user,c.oid,'UPDATE') AS can_update,
       c.relrowsecurity AS row_security
FROM expected e LEFT JOIN pg_namespace n ON n.nspname='public'
LEFT JOIN pg_class c ON c.relnamespace=n.oid AND c.relname=e.name
ORDER BY e.name;

SELECT table_name,column_name,data_type,is_nullable,column_default
FROM information_schema.columns
WHERE table_schema='public' AND table_name IN
  ('users','tickets','ticket_events','ticket_comments','ticket_attachments',
   'submission_receipts','sessions','sso_identities','login_attempts',
   'system_categories','system_category_events','ticket_notifications','ticket_notification_preferences')
ORDER BY table_name,ordinal_position;

SELECT c.relname AS table_name, con.conname, pg_get_constraintdef(con.oid) AS definition
FROM pg_constraint con JOIN pg_class c ON c.oid=con.conrelid
JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE n.nspname='public' AND c.relname IN
  ('users','tickets','ticket_events','ticket_comments','ticket_attachments','submission_receipts')
ORDER BY c.relname,con.conname;

SELECT c.relname AS table_name,t.tgname,t.tgenabled,pg_get_triggerdef(t.oid) AS definition
FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE n.nspname='public' AND NOT t.tgisinternal AND c.relname IN
  ('users','tickets','ticket_events','ticket_comments','ticket_attachments','submission_receipts')
ORDER BY c.relname,t.tgname;

SELECT sequencename,has_sequence_privilege(current_user,
  format('%I.%I',schemaname,sequencename),'USAGE') AS can_use
FROM pg_sequences WHERE schemaname='public' ORDER BY sequencename;

SELECT tablename,policyname,roles,cmd,qual,with_check FROM pg_policies
WHERE schemaname='public' AND tablename IN
  ('users','tickets','ticket_events','ticket_comments','ticket_attachments','submission_receipts','sessions')
ORDER BY tablename,policyname;

COMMIT;
