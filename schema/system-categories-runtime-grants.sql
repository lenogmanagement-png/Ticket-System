-- REVIEW ONLY until explicit approval. PostgreSQL psql script; existing roles only.
-- Supply BOTH verified role names with psql -v tms_runtime_role=... -v tms_backup_role=...
-- For a provider-owned managed runtime, review implicit ownership privileges;
-- do not create custom roles just to run this file.
-- This narrowly grants access to the four NEW tables and the new ticketing_scope
-- column. It does not alter account roles, grant destructive access, or change
-- privileges on existing core columns.
BEGIN;
GRANT SELECT, INSERT, UPDATE ON public.system_categories,
  public.ticket_notifications, public.ticket_notification_preferences TO :"tms_runtime_role";
GRANT SELECT, INSERT ON public.system_category_events TO :"tms_runtime_role";
GRANT SELECT ON public.system_categories, public.system_category_events,
  public.ticket_notifications, public.ticket_notification_preferences TO :"tms_backup_role";
-- Required by the additive system-focal scope migration (run after that migration).
GRANT SELECT (ticketing_scope), UPDATE (ticketing_scope) ON public.users TO :"tms_runtime_role";
GRANT SELECT (system_category_id, routing_queue), INSERT (system_category_id, routing_queue),
  UPDATE (system_category_id, routing_queue) ON public.tickets TO :"tms_runtime_role";
GRANT SELECT (ticketing_scope) ON public.users TO :"tms_backup_role";
GRANT SELECT (system_category_id, routing_queue) ON public.tickets TO :"tms_backup_role";
COMMIT;
-- Existing CONNECT/schema USAGE and core table/sequence/column grants must be
-- verified separately. New tables use TEXT IDs and create no new sequences.
-- Only new columns receive column-level grants; existing core grants are unchanged.
