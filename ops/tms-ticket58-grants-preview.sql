-- READ ONLY. Generate native SQL; this script grants NOTHING.
-- First confirm the real deployment database roles. They are NOT TMS user roles.
-- Replace ONLY the two NULL values below with verified role names in single quotes.
-- Do not substitute current_user or create roles merely to make this return SQL.
-- Source grants SHA256: c6ce9e7e14b2efc60e538f64bdb5010d04ad4d24dd0098e4e0241a6766ae76e3
BEGIN READ ONLY;
SET LOCAL statement_timeout = '10s';
SET LOCAL search_path = pg_catalog, public;
WITH configuration AS (
  SELECT NULL::text AS runtime_role, NULL::text AS backup_role
)
SELECT current_database() AS inspected_database, current_user AS inspection_role,
  configuration.runtime_role, configuration.backup_role,
  CASE WHEN EXISTS(SELECT 1 FROM pg_roles WHERE rolname=runtime_role)
         AND EXISTS(SELECT 1 FROM pg_roles WHERE rolname=backup_role)
  THEN 'PREPARED ONLY: review and separately authorize generated production grants'
  ELSE 'BLOCKED: supply verified existing runtime and backup database role names' END AS status,
  CASE WHEN EXISTS(SELECT 1 FROM pg_roles WHERE rolname=runtime_role)
         AND EXISTS(SELECT 1 FROM pg_roles WHERE rolname=backup_role)
  THEN format($template$BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL statement_timeout = '30s';
DO $target$ BEGIN
  IF current_database() IS DISTINCT FROM %3$L THEN
    RAISE EXCEPTION 'Database differs from the reviewed grants preview';
  END IF;
END $target$;
GRANT SELECT, INSERT, UPDATE ON public.system_categories,
  public.ticket_notifications, public.ticket_notification_preferences TO %1$I;
GRANT SELECT, INSERT ON public.system_category_events TO %1$I;
GRANT SELECT ON public.system_categories, public.system_category_events,
  public.ticket_notifications, public.ticket_notification_preferences TO %2$I;
GRANT SELECT (ticketing_scope), UPDATE (ticketing_scope) ON public.users TO %1$I;
GRANT SELECT (system_category_id, routing_queue), INSERT (system_category_id, routing_queue),
  UPDATE (system_category_id, routing_queue) ON public.tickets TO %1$I;
GRANT SELECT (ticketing_scope) ON public.users TO %2$I;
GRANT SELECT (system_category_id, routing_queue) ON public.tickets TO %2$I;
COMMIT;$template$, runtime_role, backup_role, current_database())
  ELSE NULL END AS sql_for_separate_approval
FROM configuration;
COMMIT;
