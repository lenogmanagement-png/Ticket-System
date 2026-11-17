-- TMS Ticket #58: READ-ONLY production preflight.
-- No migrations, account changes, mapping changes, grants or ticket updates.
-- No passwords, password hashes, tokens or connection strings are returned.
-- Missing routing tables are inspected through catalogs, never queried directly.
-- Run the entire batch in the verified Production Database SQL Console.

BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;

SET LOCAL statement_timeout = '10s';
SET LOCAL lock_timeout = '2s';

-- 1. Identify the inspected database/session.
-- These values do not independently prove that the published app uses this DB.
SELECT
    current_database() AS inspected_database,
    session_user AS authenticated_database_role,
    current_user AS inspected_database_role,
    current_schema() AS incoming_first_schema,
    current_setting('search_path') AS incoming_search_path,
    current_setting('server_version') AS postgres_version,
    current_setting('transaction_read_only') AS transaction_is_read_only;

SET LOCAL search_path = pg_catalog, public;

-- 2. Inspect attributes and schema privileges of THIS database role.
-- These are PostgreSQL roles, separate from users.role in the TMS application.
SELECT
    current_user AS inspected_database_role,
    r.rolsuper AS is_superuser,
    r.rolinherit AS inherits_role_privileges,
    r.rolbypassrls AS bypasses_row_level_security,
    has_schema_privilege(current_user, 'public', 'USAGE')
        AS has_public_schema_usage,
    has_schema_privilege(current_user, 'public', 'CREATE')
        AS has_public_schema_create
FROM pg_roles r
WHERE r.rolname = current_user;

-- 3. Required core and routing relations.
-- NULL metadata means the relation was not found in public.
-- Expected application tables should be permanent logged tables:
-- relkind r = ordinary table; p = partitioned table.
-- relpersistence p = permanent; u = unlogged; t = temporary.
WITH expected(table_name) AS (
    VALUES
        ('users'),
        ('tickets'),
        ('ticket_events'),
        ('ticket_comments'),
        ('ticket_attachments'),
        ('sso_identities'),
        ('sessions'),
        ('submission_receipts'),
        ('login_attempts'),
        ('system_categories'),
        ('system_category_events'),
        ('ticket_notifications'),
        ('ticket_notification_preferences')
)
SELECT
    e.table_name,
    c.oid IS NOT NULL AS exists_in_public,
    c.relkind AS relation_kind,
    c.relpersistence AS persistence,
    c.relrowsecurity AS row_level_security_enabled,
    pg_get_userbyid(c.relowner) AS relation_owner,
    CASE
        WHEN c.relkind IN ('r', 'p', 'm')
        THEN pg_total_relation_size(c.oid)
    END AS bytes_including_indexes
FROM expected e
LEFT JOIN pg_namespace n
    ON n.nspname = 'public'
LEFT JOIN pg_class c
    ON c.relnamespace = n.oid
   AND c.relname = e.table_name
ORDER BY e.table_name;

-- 4. Relevant existing columns and all routing-specific columns.
-- Catalog joins remain valid when a table or column does not exist.
WITH expected(table_name, column_name) AS (
    VALUES
        ('users', 'id'),
        ('users', 'email'),
        ('users', 'role'),
        ('users', 'status'),
        ('users', 'deleted_at'),
        ('users', 'ticketing_scope'),
        ('tickets', 'id'),
        ('tickets', 'created_by'),
        ('tickets', 'assigned_to'),
        ('tickets', 'status'),
        ('tickets', 'category'),
        ('tickets', 'priority'),
        ('tickets', 'created_at'),
        ('tickets', 'updated_at'),
        ('tickets', 'system_category_id'),
        ('tickets', 'routing_queue'),
        ('ticket_events', 'id'),
        ('ticket_events', 'ticket_id'),
        ('ticket_events', 'action'),
        ('ticket_events', 'actor_id'),
        ('ticket_events', 'note'),
        ('ticket_events', 'created_at'),
        ('system_categories', 'id'),
        ('system_categories', 'name'),
        ('system_categories', 'active'),
        ('system_categories', 'primary_focal_id'),
        ('system_categories', 'backup_focal_id'),
        ('system_categories', 'default_queue'),
        ('system_category_events', 'id'),
        ('system_category_events', 'category_id'),
        ('system_category_events', 'actor_id'),
        ('system_category_events', 'before_config'),
        ('system_category_events', 'after_config'),
        ('system_category_events', 'created_at'),
        ('ticket_notifications', 'id'),
        ('ticket_notifications', 'user_id'),
        ('ticket_notifications', 'ticket_id'),
        ('ticket_notifications', 'event_id'),
        ('ticket_notifications', 'kind'),
        ('ticket_notifications', 'message'),
        ('ticket_notifications', 'read_at'),
        ('ticket_notifications', 'created_at'),
        ('ticket_notification_preferences', 'user_id'),
        ('ticket_notification_preferences', 'assignment'),
        ('ticket_notification_preferences', 'status')
)
SELECT
    e.table_name,
    e.column_name,
    a.attname IS NOT NULL AS column_present,
    format_type(a.atttypid, a.atttypmod) AS actual_type,
    a.attnotnull AS is_not_null,
    pg_get_expr(d.adbin, d.adrelid) AS column_default
FROM expected e
LEFT JOIN pg_namespace n
    ON n.nspname = 'public'
LEFT JOIN pg_class c
    ON c.relnamespace = n.oid
   AND c.relname = e.table_name
LEFT JOIN pg_attribute a
    ON a.attrelid = c.oid
   AND a.attname = e.column_name
   AND a.attnum > 0
   AND NOT a.attisdropped
LEFT JOIN pg_attrdef d
    ON d.adrelid = c.oid
   AND d.adnum = a.attnum
ORDER BY e.table_name, e.column_name;

-- 5. Existing keys, foreign keys and CHECK constraints.
-- No reference to a missing relation is cast to regclass.
SELECT
    c.relname AS table_name,
    k.conname AS constraint_name,
    k.contype AS constraint_type,
    k.convalidated AS is_validated,
    pg_get_constraintdef(k.oid) AS definition
FROM pg_constraint k
JOIN pg_class c ON c.oid = k.conrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relname IN (
      'users',
      'tickets',
      'ticket_events',
      'system_categories',
      'system_category_events',
      'ticket_notifications',
      'ticket_notification_preferences'
  )
ORDER BY c.relname, k.conname;

-- 6. Existing index definitions and validity.
SELECT
    c.relname AS table_name,
    i.relname AS index_name,
    x.indisvalid AS is_valid,
    x.indisready AS is_ready,
    pg_get_indexdef(x.indexrelid) AS definition
FROM pg_index x
JOIN pg_class c ON c.oid = x.indrelid
JOIN pg_class i ON i.oid = x.indexrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relname IN (
      'tickets',
      'ticket_events',
      'system_categories',
      'system_category_events',
      'ticket_notifications',
      'ticket_notification_preferences'
  )
ORDER BY c.relname, i.relname;

-- 7. Effective TABLE privileges for the inspected role.
-- This checks privileges only; it does not exercise any write operation.
-- A false table-wide flag can coexist with narrower column-level grants.
SELECT
    current_user AS inspected_database_role,
    c.relname AS table_name,
    has_table_privilege(current_user, c.oid, 'SELECT') AS can_select,
    has_table_privilege(current_user, c.oid, 'INSERT') AS can_insert,
    has_table_privilege(current_user, c.oid, 'UPDATE') AS can_update,
    has_table_privilege(current_user, c.oid, 'DELETE') AS can_delete,
    has_table_privilege(current_user, c.oid, 'TRUNCATE') AS can_truncate,
    has_table_privilege(current_user, c.oid, 'REFERENCES') AS can_reference
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relkind IN ('r', 'p')
  AND c.relname IN (
      'users',
      'tickets',
      'ticket_events',
      'ticket_comments',
      'ticket_attachments',
      'sso_identities',
      'sessions',
      'submission_receipts',
      'login_attempts',
      'system_categories',
      'system_category_events',
      'ticket_notifications',
      'ticket_notification_preferences'
  )
ORDER BY c.relname;

-- 8. Effective privileges on relevant EXISTING columns.
-- Absent columns produce no privilege row; section 4 reports their absence.
SELECT
    current_user AS inspected_database_role,
    c.relname AS table_name,
    a.attname AS column_name,
    has_column_privilege(current_user, c.oid, a.attnum, 'SELECT')
        AS can_select,
    has_column_privilege(current_user, c.oid, a.attnum, 'INSERT')
        AS can_insert,
    has_column_privilege(current_user, c.oid, a.attnum, 'UPDATE')
        AS can_update
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_attribute a ON a.attrelid = c.oid
WHERE n.nspname = 'public'
  AND c.relkind IN ('r', 'p')
  AND a.attnum > 0
  AND NOT a.attisdropped
  AND (
      (c.relname = 'users'
       AND a.attname IN ('id', 'email', 'role', 'status',
                        'deleted_at', 'ticketing_scope'))
      OR
      (c.relname = 'tickets'
       AND a.attname IN ('created_by', 'assigned_to',
                        'system_category_id', 'routing_queue', 'status'))
  )
ORDER BY c.relname, a.attnum;

-- 9. Effective privileges on existing public sequences.
-- No nextval(), setval() or other sequence mutation is performed.
SELECT
    current_user AS inspected_database_role,
    c.relname AS sequence_name,
    has_sequence_privilege(current_user, c.oid, 'USAGE') AS can_use,
    has_sequence_privilege(current_user, c.oid, 'SELECT') AS can_select,
    has_sequence_privilege(current_user, c.oid, 'UPDATE') AS can_update
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relkind = 'S'
ORDER BY c.relname;

-- 10. Aggregate relation statistics, without ticket/account contents.
-- These are APPROXIMATE statistics, not exact preservation baselines.
-- Missing tables return NULL statistics.
WITH expected(table_name) AS (
    VALUES
        ('users'),
        ('tickets'),
        ('ticket_events'),
        ('ticket_comments'),
        ('ticket_attachments'),
        ('sso_identities'),
        ('submission_receipts'),
        ('system_categories'),
        ('system_category_events'),
        ('ticket_notifications'),
        ('ticket_notification_preferences')
)
SELECT
    e.table_name,
    s.n_live_tup AS estimated_live_rows,
    s.last_analyze,
    s.last_autoanalyze
FROM expected e
LEFT JOIN pg_stat_all_tables s
    ON s.schemaname = 'public'
   AND s.relname = e.table_name
ORDER BY e.table_name;

-- 11. Isaac eligibility: only verified ID 10 or the exact expected email.
-- Optional fields are extracted individually so absent ticketing_scope
-- does not cause an undefined-column error. No whole account row is returned.
-- Eligibility requires status AND deleted_at fields to exist.
WITH candidates AS (
    SELECT
        u.id,
        u.role,
        lower(u.email) = 'isaac@lenog.com.my' AS matches_expected_email,
        to_jsonb(u)->>'status' AS account_status,
        to_jsonb(u) ? 'deleted_at' AS deleted_at_field_present,
        (to_jsonb(u)->>'deleted_at') IS NOT NULL AS is_deleted,
        to_jsonb(u) ? 'ticketing_scope' AS scope_field_present,
        to_jsonb(u)->>'ticketing_scope' AS ticketing_scope
    FROM public.users u
    WHERE u.id = 10
       OR lower(u.email) = 'isaac@lenog.com.my'
)
SELECT
    id AS candidate_user_id,
    id = 10 AS matches_verified_user_id,
    matches_expected_email,
    role AS existing_application_role,
    role = 'admin' AS existing_admin_role_preserved,
    account_status,
    deleted_at_field_present,
    is_deleted,
    scope_field_present,
    ticketing_scope,
    (
        matches_expected_email
        AND account_status = 'active'
        AND deleted_at_field_present
        AND NOT is_deleted
    ) IS TRUE AS eligible_active_exact_email_account
FROM candidates
ORDER BY id;

-- 12. Exact-email uniqueness and verified-ID eligibility.
-- Counts reflect only rows visible to the inspected role under any RLS.
SELECT
    count(*) AS exact_email_accounts_visible,
    count(*) FILTER (
        WHERE to_jsonb(u)->>'status' = 'active'
          AND to_jsonb(u) ? 'deleted_at'
          AND (to_jsonb(u)->>'deleted_at') IS NULL
    ) AS eligible_active_exact_email_accounts_visible,
    count(*) FILTER (
        WHERE u.id = 10
          AND u.role = 'admin'
          AND to_jsonb(u)->>'status' = 'active'
          AND to_jsonb(u) ? 'deleted_at'
          AND (to_jsonb(u)->>'deleted_at') IS NULL
    ) = 1 AS verified_id_10_is_eligible_admin
FROM public.users u
WHERE lower(u.email) = 'isaac@lenog.com.my';

-- 13. Aggregate existing non-Isaac Admin oversight candidates.
-- This does not grant scope or certify that every candidate is authorized.
-- Before migration, missing ticketing_scope is expected.
SELECT
    count(*) FILTER (
        WHERE u.role = 'admin'
          AND to_jsonb(u)->>'status' = 'active'
          AND to_jsonb(u) ? 'deleted_at'
          AND (to_jsonb(u)->>'deleted_at') IS NULL
    ) AS other_active_admin_candidates_visible,
    count(*) FILTER (
        WHERE u.role = 'admin'
          AND to_jsonb(u)->>'status' = 'active'
          AND to_jsonb(u) ? 'deleted_at'
          AND (to_jsonb(u)->>'deleted_at') IS NULL
          AND to_jsonb(u)->>'ticketing_scope' = 'super_admin'
    ) AS other_active_explicit_super_admins_visible
FROM public.users u
WHERE u.id <> 10
  AND lower(u.email) <> 'isaac@lenog.com.my';

-- 14. Existing business/retention trigger metadata.
-- Trigger functions are not executed and function bodies are not displayed.
SELECT
    c.relname AS table_name,
    t.tgname AS trigger_name,
    t.tgenabled AS enabled_mode,
    pg_get_triggerdef(t.oid) AS definition
FROM pg_trigger t
JOIN pg_class c ON c.oid = t.tgrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND NOT t.tgisinternal
  AND c.relname IN (
      'users',
      'tickets',
      'ticket_events',
      'ticket_comments',
      'ticket_attachments',
      'submission_receipts'
  )
ORDER BY c.relname, t.tgname;

COMMIT;
