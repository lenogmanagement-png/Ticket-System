-- READ ONLY, SQL Console compatible. No GRANT, DDL, account or ticket writes.
-- Replace the TWO NULL values with privately verified EXISTING database roles.
-- These are Publishing's actual database login role and the backup database role,
-- NOT TMS application roles such as admin. Never guess them or use current_user
-- merely because it is the SQL Console role. This script works before migration.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '10s';
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public;
WITH configuration AS (
  SELECT NULL::text AS runtime_role, NULL::text AS backup_role
), roles AS (
  SELECT 'runtime'::text AS purpose,runtime_role AS role_name FROM configuration
  UNION ALL SELECT 'backup',backup_role FROM configuration
), known_roles AS (
  SELECT r.*,p.oid AS role_oid,p.rolsuper,p.rolbypassrls FROM roles r
  LEFT JOIN pg_roles p ON p.rolname=r.role_name
), tables(table_name) AS (VALUES
  ('users'),('tickets'),('ticket_events'),('ticket_comments'),('ticket_attachments'),
  ('sso_identities'),('sessions'),('submission_receipts'),('login_attempts'),
  ('system_categories'),('system_category_events'),('ticket_notifications'),('ticket_notification_preferences')
), objects AS (
  SELECT t.table_name,c.oid,c.relrowsecurity,c.relforcerowsecurity FROM tables t
  LEFT JOIN pg_namespace n ON n.nspname='public'
  LEFT JOIN pg_class c ON c.relnamespace=n.oid AND c.relname=t.table_name AND c.relkind IN ('r','p')
), columns_needed(table_name,column_name,privilege) AS (VALUES
  ('users','ticketing_scope','SELECT'),('users','ticketing_scope','UPDATE'),
  ('tickets','system_category_id','SELECT'),('tickets','system_category_id','INSERT'),('tickets','system_category_id','UPDATE'),
  ('tickets','routing_queue','SELECT'),('tickets','routing_queue','INSERT'),('tickets','routing_queue','UPDATE')
), checks AS (
  SELECT r.purpose,r.role_name,'ROLE'::text AS object_kind,coalesce(r.role_name,'NOT SUPPLIED') AS object_name,
    'EXISTS'::text AS privilege,r.role_oid IS NOT NULL AS target_exists,
    r.role_oid IS NOT NULL AS privilege_available,NULL::boolean AS rls_enabled,NULL::boolean AS rls_forced,
    'Role must be verified against actual Publishing/backup connection; existence alone does not verify identity.'::text AS interpretation
  FROM known_roles r
  UNION ALL
  SELECT r.purpose,r.role_name,'SCHEMA','public','USAGE',n.oid IS NOT NULL,
    CASE WHEN r.role_oid IS NOT NULL AND n.oid IS NOT NULL THEN has_schema_privilege(r.role_oid,n.oid,'USAGE') END,
    NULL,NULL,'Required; no privileges are changed.'
  FROM known_roles r LEFT JOIN pg_namespace n ON n.nspname='public'
  UNION ALL
  SELECT r.purpose,r.role_name,'TABLE','public.'||o.table_name,p.privilege,o.oid IS NOT NULL,
    CASE WHEN r.role_oid IS NOT NULL AND o.oid IS NOT NULL THEN has_table_privilege(r.role_oid,o.oid,p.privilege) END,
    o.relrowsecurity,o.relforcerowsecurity,
    CASE WHEN o.oid IS NULL THEN 'Missing object: inspect schema preflight; expected additions are not installed.'
      ELSE 'Table-wide flag only. For column-only grants, DBA must verify every column used by the app. RLS policies need separate review.' END
  FROM known_roles r CROSS JOIN objects o CROSS JOIN (VALUES('SELECT'),('INSERT'),('UPDATE')) p(privilege)
  WHERE r.purpose='runtime' OR p.privilege='SELECT'
  UNION ALL
  SELECT r.purpose,r.role_name,'COLUMN','public.'||e.table_name||'.'||e.column_name,e.privilege,a.attnum IS NOT NULL,
    CASE WHEN r.role_oid IS NOT NULL AND a.attnum IS NOT NULL THEN has_column_privilege(r.role_oid,o.oid,a.attnum,e.privilege) END,
    o.relrowsecurity,o.relforcerowsecurity,'Runtime needs listed new-column privileges; backup needs SELECT only.'
  FROM known_roles r CROSS JOIN columns_needed e JOIN objects o ON o.table_name=e.table_name
  LEFT JOIN pg_attribute a ON a.attrelid=o.oid AND a.attname=e.column_name AND a.attnum>0 AND NOT a.attisdropped
  WHERE r.purpose='runtime' OR e.privilege='SELECT'
  UNION ALL
  SELECT r.purpose,r.role_name,'SEQUENCE','public.'||c.relname,
    CASE WHEN r.purpose='runtime' THEN 'USAGE' ELSE 'SELECT' END,true,
    CASE WHEN r.role_oid IS NOT NULL THEN has_sequence_privilege(r.role_oid,c.oid,CASE WHEN r.purpose='runtime' THEN 'USAGE' ELSE 'SELECT' END) END,
    NULL,NULL,'Review sequences actually used by app/backup; routing additions create no new sequences.'
  FROM known_roles r CROSS JOIN pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE n.nspname='public' AND c.relkind='S'
  UNION ALL
  SELECT r.purpose,r.role_name,'BACKUP_TABLE','public.'||c.relname,'SELECT',true,
    CASE WHEN r.role_oid IS NOT NULL THEN has_table_privilege(r.role_oid,c.oid,'SELECT') END,
    c.relrowsecurity,c.relforcerowsecurity,'Backup must include CAPA/UAUC and all other business tables present; review RLS/column grants and restore evidence.'
  FROM known_roles r CROSS JOIN pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
  WHERE r.purpose='backup' AND n.nspname='public' AND c.relkind IN ('r','p')
)
SELECT current_database() AS inspected_database,current_user AS inspection_role,
  purpose,role_name,object_kind,object_name,privilege,target_exists,privilege_available,
  rls_enabled,rls_forced,interpretation
FROM checks ORDER BY purpose,object_kind,object_name,privilege;
COMMIT;
-- This is a diagnostic matrix, NOT an automatic pass/fail certification.
-- Runtime required new-table privileges: SELECT/INSERT/UPDATE on categories,
-- notifications and preferences; SELECT/INSERT ONLY on category events.
-- No UPDATE on audit events is required. Existing core DML/schema/sequence grants
-- remain separately reviewed. Invalid role inputs/NULL flags block verification.
-- has_*_privilege is metadata inspection and does not exercise a production write.
