-- Explicit, additive follow-up to system-categories-postgres.sql.
-- REVIEW / APPROVAL REQUIRED. No historical ticket reassignment or account creation.
BEGIN;
SET LOCAL search_path = public;
SELECT pg_advisory_xact_lock(hashtext('lenog-system-categories-v1'));
ALTER TABLE users ADD COLUMN IF NOT EXISTS ticketing_scope TEXT NOT NULL DEFAULT 'legacy'
  CHECK (ticketing_scope IN ('legacy','system_focal','super_admin'));
DO $$
DECLARE focal_id INTEGER; matches INTEGER; old_config TEXT; new_config TEXT;
BEGIN
  SELECT count(*),min(id) INTO matches,focal_id FROM users
    WHERE lower(email)='isaac@lenog.com.my' AND status='active' AND deleted_at IS NULL;
  IF matches = 0 THEN RAISE EXCEPTION 'Existing active Isaac account not found; review required, no account was created'; END IF;
  IF matches > 1 THEN RAISE EXCEPTION 'Ambiguous existing Isaac account; review required'; END IF;
  IF matches = 1 AND NOT EXISTS(SELECT 1 FROM system_category_events WHERE id='project-hub-isaac-scope-v1') THEN
    SELECT row_to_json(c)::text INTO old_config FROM system_categories c WHERE id='project-hub' FOR UPDATE;
    IF old_config IS NULL THEN RAISE EXCEPTION 'Install the approved system categories migration first'; END IF;
    UPDATE system_categories SET primary_focal_id=focal_id,
      backup_focal_id=CASE WHEN backup_focal_id=focal_id THEN NULL ELSE backup_focal_id END WHERE id='project-hub';
    SELECT row_to_json(c)::text INTO new_config FROM system_categories c WHERE id='project-hub';
    INSERT INTO system_category_events(id,category_id,actor_id,before_config,after_config)
      VALUES('project-hub-isaac-scope-v1','project-hub',NULL,old_config,new_config);
  END IF;
END $$;
-- Existing authorized Admins retain oversight; this grants no new account role.
UPDATE users SET ticketing_scope='super_admin' WHERE role='admin' AND ticketing_scope='legacy' AND lower(email)<>'isaac@lenog.com.my';
UPDATE users SET ticketing_scope='system_focal'
WHERE (ticketing_scope='legacy' AND id IN (
  SELECT primary_focal_id FROM system_categories UNION SELECT backup_focal_id FROM system_categories
)) OR lower(email)='isaac@lenog.com.my';
DO $$ BEGIN
  IF NOT EXISTS(SELECT 1 FROM users WHERE role='admin' AND ticketing_scope='super_admin'
    AND status='active' AND deleted_at IS NULL AND lower(email)<>'isaac@lenog.com.my')
  THEN RAISE EXCEPTION 'An existing authorized OEBT Super Admin is required; no accounts were created'; END IF;
END $$;
COMMIT;
