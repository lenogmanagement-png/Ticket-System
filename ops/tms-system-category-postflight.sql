-- READ-ONLY. Run after a separately approved migration, as the verified web role.
-- psql -X -v ON_ERROR_STOP=1 -f ops/tms-system-category-postflight.sql
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '10s';
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public;
SELECT c.id,c.name,c.active,c.primary_focal_id,p.name AS primary_name,p.status AS primary_status,
       p.deleted_at AS primary_deleted_at,c.backup_focal_id,b.name AS backup_name,
       b.status AS backup_status,b.deleted_at AS backup_deleted_at,c.default_queue,
       CASE WHEN p.status='active' AND p.deleted_at IS NULL THEN p.name
            WHEN b.status='active' AND b.deleted_at IS NULL THEN b.name
            ELSE c.default_queue END AS effective_routing
FROM public.system_categories c LEFT JOIN public.users p ON p.id=c.primary_focal_id
LEFT JOIN public.users b ON b.id=c.backup_focal_id ORDER BY c.name;
SELECT count(*) AS total_tickets,
       count(*) FILTER (WHERE system_category_id IS NULL) AS historical_or_unclassified,
       count(*) FILTER (WHERE system_category_id IS NOT NULL) AS classified
FROM public.tickets;
SELECT id,category_id,actor_id,before_config,after_config,created_at
FROM public.system_category_events ORDER BY created_at,id;
SELECT c.relname,c.relpersistence,
       has_table_privilege(current_user,c.oid,'SELECT') AS can_select,
       has_table_privilege(current_user,c.oid,'INSERT') AS can_insert,
       has_table_privilege(current_user,c.oid,'UPDATE') AS can_update,
       has_table_privilege(current_user,c.oid,'DELETE') AS can_delete
FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE n.nspname='public' AND c.relname IN
 ('system_categories','system_category_events','ticket_notifications','ticket_notification_preferences')
ORDER BY c.relname;
SELECT a.attname,
       has_column_privilege(current_user,a.attrelid,a.attnum,'SELECT') AS can_select,
       has_column_privilege(current_user,a.attrelid,a.attnum,'INSERT') AS can_insert,
       has_column_privilege(current_user,a.attrelid,a.attnum,'UPDATE') AS can_update
FROM pg_attribute a WHERE a.attrelid='public.tickets'::regclass
AND a.attname IN ('system_category_id','routing_queue') AND NOT a.attisdropped;
SELECT id,name,email,role,ticketing_scope FROM public.users WHERE lower(email)='isaac@lenog.com.my';
COMMIT;
