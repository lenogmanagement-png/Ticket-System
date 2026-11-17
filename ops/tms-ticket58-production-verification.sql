-- READ ONLY. Prepared for production Isaac Funk, verified account ID 10.
-- Run ONLY after separately approved migrations, against the verified production
-- database; repeat privilege inspection as the actual web role. Not executed here.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '10s';
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public;
SELECT current_database() AS inspected_database, current_user AS inspection_role,
       current_setting('transaction_read_only') AS inspection_is_read_only;

WITH isaac AS (
  SELECT * FROM public.users WHERE lower(email)='isaac@lenog.com.my'
), eligible AS (
  SELECT * FROM isaac WHERE status='active' AND deleted_at IS NULL
)
SELECT (SELECT count(*)=1 FROM isaac) AS unique_exact_email_account,
       EXISTS(SELECT 1 FROM eligible WHERE id=10 AND role='admin') AS isaac_10_active_admin_preserved,
       EXISTS(SELECT 1 FROM eligible WHERE id=10 AND ticketing_scope='system_focal') AS isaac_10_ticketing_focal,
       EXISTS(SELECT 1 FROM public.system_categories c JOIN eligible i ON i.id=c.primary_focal_id
              WHERE c.id='project-hub' AND c.active=1 AND i.id=10
                AND (SELECT count(*) FROM eligible)=1) AS project_hub_routes_to_10,
       EXISTS(SELECT 1 FROM public.users WHERE id<>10 AND lower(email)<>'isaac@lenog.com.my'
              AND role='admin' AND ticketing_scope='super_admin'
              AND status='active' AND deleted_at IS NULL) AS other_active_super_admin;

SELECT c.id,c.name,c.active,c.primary_focal_id,c.backup_focal_id,c.default_queue,
       p.email AS primary_email,p.role AS primary_shared_role,p.ticketing_scope
FROM public.system_categories c LEFT JOIN public.users p ON p.id=c.primary_focal_id
WHERE c.id='project-hub';

SELECT c.relname AS table_name,k.conname,k.convalidated,pg_get_constraintdef(k.oid) AS definition
FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE n.nspname='public' AND c.relname IN
  ('users','tickets','system_categories','system_category_events','ticket_notifications','ticket_notification_preferences')
ORDER BY c.relname,k.conname;

WITH expected(table_name,column_name) AS (VALUES
  ('users','ticketing_scope'),('tickets','system_category_id'),('tickets','routing_queue'))
SELECT e.table_name,e.column_name,
       has_column_privilege(current_user,format('%I.%I','public',e.table_name),e.column_name,'SELECT') AS can_select,
       has_column_privilege(current_user,format('%I.%I','public',e.table_name),e.column_name,'INSERT') AS can_insert,
       has_column_privilege(current_user,format('%I.%I','public',e.table_name),e.column_name,'UPDATE') AS can_update
FROM expected e ORDER BY e.table_name,e.column_name;

SELECT count(*) AS classified_project_hub,
       count(*) FILTER (WHERE assigned_to=10) AS assigned_to_10,
       count(*) FILTER (WHERE assigned_to IS NULL) AS unassigned
FROM public.tickets WHERE system_category_id='project-hub';
-- Counts need a before/after baseline; old assignments are intentionally retained.
SELECT id,status,category,system_category_id,assigned_to,routing_queue
FROM public.tickets WHERE id=58;
SELECT id,category_id,actor_id,before_config,after_config,created_at
FROM public.system_category_events WHERE category_id='project-hub' ORDER BY created_at,id;
COMMIT;
