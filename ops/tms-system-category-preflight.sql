-- READ-ONLY production review. No migration, grants, account or ticket changes.
-- Run only in the operator-verified Live database. Do not substitute Editor data.
-- psql -X -v ON_ERROR_STOP=1 -f ops/tms-system-category-preflight.sql
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '10s';
SET LOCAL lock_timeout = '2s';
SELECT current_database() AS database_name, current_user AS inspection_role,
       current_schema() AS session_first_search_schema, current_setting('search_path') AS search_path,
       current_setting('server_version') AS postgres_version,
       current_setting('transaction_read_only') AS inspection_is_read_only;
-- The identity query reports the incoming session search_path. Pin it below for
-- safe catalog inspection. The deployed web pool must use search_path=public.
SET LOCAL search_path = pg_catalog, public;

WITH expected(table_name) AS (VALUES
  ('users'),('tickets'),('ticket_events'),('ticket_comments'),('ticket_attachments'),
  ('sso_identities'),('sessions'),('submission_receipts'),('login_attempts'),
  ('system_categories'),('system_category_events'),('ticket_notifications'),('ticket_notification_preferences'))
SELECT e.table_name, c.oid IS NOT NULL AS exists_in_public,
       c.relkind, c.relpersistence, c.relrowsecurity,
       pg_get_userbyid(c.relowner) AS table_owner,
       CASE WHEN c.oid IS NOT NULL THEN pg_total_relation_size(c.oid) END AS bytes_including_indexes,
       c.relacl::text AS relation_acl
FROM expected e LEFT JOIN pg_namespace n ON n.nspname='public'
LEFT JOIN pg_class c ON c.relnamespace=n.oid AND c.relname=e.table_name
ORDER BY e.table_name;

WITH expected(table_name,column_name) AS (VALUES
  ('users','ticketing_scope'),
  ('tickets','system_category_id'),('tickets','routing_queue'),
  ('system_categories','id'),('system_categories','name'),('system_categories','active'),
  ('system_categories','primary_focal_id'),('system_categories','backup_focal_id'),('system_categories','default_queue'),
  ('system_category_events','id'),('system_category_events','category_id'),('system_category_events','actor_id'),
  ('system_category_events','before_config'),('system_category_events','after_config'),('system_category_events','created_at'),
  ('ticket_notifications','id'),('ticket_notifications','user_id'),('ticket_notifications','ticket_id'),
  ('ticket_notifications','event_id'),('ticket_notifications','kind'),('ticket_notifications','message'),
  ('ticket_notifications','read_at'),('ticket_notifications','created_at'),
  ('ticket_notification_preferences','user_id'),('ticket_notification_preferences','assignment'),('ticket_notification_preferences','status'))
SELECT e.table_name,e.column_name,a.attname IS NOT NULL AS column_present,
       format_type(a.atttypid,a.atttypmod) AS actual_type,a.attnotnull,
       pg_get_expr(d.adbin,d.adrelid) AS column_default
FROM expected e LEFT JOIN pg_namespace n ON n.nspname='public'
LEFT JOIN pg_class c ON c.relnamespace=n.oid AND c.relname=e.table_name
LEFT JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname=e.column_name AND a.attnum>0 AND NOT a.attisdropped
LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
ORDER BY e.table_name,e.column_name;

SELECT c.relname AS table_name,k.conname,k.contype,k.convalidated,pg_get_constraintdef(k.oid) AS definition
FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE n.nspname='public' AND c.relname IN ('tickets','system_categories','system_category_events','ticket_notifications','ticket_notification_preferences')
ORDER BY c.relname,k.conname;

SELECT c.relname AS table_name,i.relname AS index_name,x.indisvalid,x.indisready,pg_get_indexdef(x.indexrelid) AS definition
FROM pg_index x JOIN pg_class c ON c.oid=x.indrelid JOIN pg_class i ON i.oid=x.indexrelid
JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE n.nspname='public' AND c.relname IN ('tickets','system_categories','system_category_events','ticket_notifications','ticket_notification_preferences')
ORDER BY c.relname,i.relname;

SELECT c.relname AS table_name,
       has_table_privilege(current_user,c.oid,'SELECT') AS can_select,
       has_table_privilege(current_user,c.oid,'INSERT') AS can_insert,
       has_table_privilege(current_user,c.oid,'UPDATE') AS can_update,
       has_table_privilege(current_user,c.oid,'DELETE') AS can_delete,
       has_table_privilege(current_user,c.oid,'TRUNCATE') AS can_truncate,
       has_table_privilege(current_user,c.oid,'REFERENCES') AS can_reference
FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE n.nspname='public' AND c.relkind IN ('r','p') AND c.relname IN
 ('users','tickets','ticket_events','system_categories','system_category_events','ticket_notifications','ticket_notification_preferences')
ORDER BY c.relname;
-- Privileges above describe inspection_role. Repeat as the real web role, or have
-- the DBA inspect that exact role's grants; an owner inspection does not prove web access.

SELECT 'users' AS table_name,count(*) AS rows FROM public.users
UNION ALL SELECT 'tickets',count(*) FROM public.tickets
UNION ALL SELECT 'ticket_events',count(*) FROM public.ticket_events
UNION ALL SELECT 'ticket_comments',count(*) FROM public.ticket_comments
UNION ALL SELECT 'ticket_attachments',count(*) FROM public.ticket_attachments
UNION ALL SELECT 'sso_identities',count(*) FROM public.sso_identities
UNION ALL SELECT 'submission_receipts',count(*) FROM public.submission_receipts;
SELECT status,count(*) AS tickets FROM public.tickets GROUP BY status ORDER BY status;

-- Broad human-review candidates. A match is not proof of Isaac's identity.
SELECT u.id,u.name,u.email,u.role,u.status,u.deleted_at,
       (u.status='active' AND u.deleted_at IS NULL) AS eligible_in_focal_dropdown,
       (u.status='active' AND u.deleted_at IS NULL AND (lower(u.name)='isaac' OR lower(u.name) LIKE 'isaac %')) AS initial_seed_candidate,
       (SELECT count(*) FROM public.sso_identities s WHERE s.user_id=u.id) AS existing_sso_links
FROM public.users u
WHERE lower(u.name) LIKE '%isaac%' OR lower(u.email) LIKE '%isaac%'
ORDER BY u.id;
SELECT count(*) AS initial_active_isaac_name_matches
FROM public.users WHERE status='active' AND deleted_at IS NULL
AND (lower(name)='isaac' OR lower(name) LIKE 'isaac %');

SELECT c.relname AS table_name,t.tgname,t.tgenabled,pg_get_triggerdef(t.oid) AS definition
FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE n.nspname='public' AND NOT t.tgisinternal
AND c.relname IN ('users','tickets','ticket_events','ticket_comments','ticket_attachments','submission_receipts')
ORDER BY c.relname,t.tgname;
COMMIT;
