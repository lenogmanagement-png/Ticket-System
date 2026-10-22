-- READ ONLY. Run as the existing published application's database role.
-- Every allowed value must be TRUE; owner/inherited rights may already suffice.
-- This query does not grant anything or create/change roles.
WITH tables(name,rights) AS (VALUES
  ('users',ARRAY['SELECT']),
  ('capa_counter',ARRAY['SELECT','UPDATE']),
  ('capa_records',ARRAY['SELECT','INSERT','UPDATE']),
  ('capa_actions',ARRAY['SELECT','INSERT','UPDATE']),
  ('capa_comments',ARRAY['SELECT','INSERT']),
  ('capa_events',ARRAY['SELECT','INSERT']),
  ('capa_receipts',ARRAY['SELECT','INSERT'])
)
SELECT current_user AS runtime_role,'public.'||name AS object,privilege,
  has_table_privilege(current_user,'public.'||name,privilege) AS allowed
FROM tables CROSS JOIN LATERAL unnest(rights) privilege
UNION ALL
SELECT current_user,'public.'||name,'USAGE',
  has_sequence_privilege(current_user,'public.'||name,'USAGE')
FROM unnest(ARRAY['capa_records_id_seq','capa_actions_id_seq',
  'capa_comments_id_seq','capa_events_id_seq']) name
UNION ALL
SELECT current_user,'public','SCHEMA USAGE',has_schema_privilege(current_user,'public','USAGE');
