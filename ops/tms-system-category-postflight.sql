-- READ-ONLY. Run after a separately approved migration, as the verified web role.
-- psql -X -v ON_ERROR_STOP=1 -f ops/tms-system-category-postflight.sql
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '10s';
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public;
SELECT current_database() AS inspected_database, current_user AS inspection_role;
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
-- Database configuration checks. These do not prove that running web instances
-- have revalidated their cached readiness or that this role is the actual web role.
WITH isaac AS (
  SELECT id,role,ticketing_scope FROM public.users
  WHERE lower(email)='isaac@lenog.com.my' AND status='active' AND deleted_at IS NULL
), expected_indexes(index_name) AS (VALUES
  ('idx_notifications_user'),('idx_tickets_system_category'),('idx_tickets_assigned'),('idx_system_category_name')
)
SELECT (SELECT count(*)=1 FROM isaac) AS exactly_one_active_isaac,
       EXISTS(SELECT 1 FROM isaac WHERE role='admin' AND ticketing_scope='system_focal') AS isaac_admin_with_focal_scope,
       EXISTS(SELECT 1 FROM public.system_categories c JOIN isaac i ON i.id=c.primary_focal_id
              WHERE c.id='project-hub' AND c.active=1) AS project_hub_active_and_routes_to_isaac,
       EXISTS(SELECT 1 FROM public.users WHERE role='admin' AND ticketing_scope='super_admin'
              AND status='active' AND deleted_at IS NULL AND lower(email)<>'isaac@lenog.com.my') AS active_oebt_super_admin_exists,
       (SELECT count(*)=4 AND bool_and(c.relpersistence='p' AND c.relkind IN ('r','p'))
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'
        AND c.relname IN ('system_categories','system_category_events','ticket_notifications','ticket_notification_preferences')) AS routing_tables_permanent_logged,
       NOT EXISTS(SELECT 1 FROM expected_indexes e WHERE NOT EXISTS (
         SELECT 1 FROM pg_class i JOIN pg_namespace n ON n.oid=i.relnamespace JOIN pg_index x ON x.indexrelid=i.oid
         WHERE n.nspname='public' AND i.relname=e.index_name AND x.indisvalid AND x.indisready)) AS required_named_indexes_valid,
       has_schema_privilege(current_user,'public','USAGE') AS inspection_role_has_schema_usage,
       has_column_privilege(current_user,'public.users','ticketing_scope','SELECT') AS inspection_role_reads_scope,
       has_column_privilege(current_user,'public.users','ticketing_scope','UPDATE') AS inspection_role_updates_scope;
SELECT id,name,email,role,status,ticketing_scope FROM public.users
WHERE role='admin' AND ticketing_scope='super_admin' AND status='active' AND deleted_at IS NULL ORDER BY id;
COMMIT;
