-- Installed once, exclusively by the guarded initializer in an EMPTY database.
CREATE TABLE lenog_launch (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  launch_id TEXT NOT NULL UNIQUE,
  target_id TEXT NOT NULL,
  initialized_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
-- No foreign key: history survives an administrator deleting a ticket/account.
CREATE TABLE audit_history (
  id BIGSERIAL PRIMARY KEY,
  table_name TEXT NOT NULL,
  operation TEXT NOT NULL,
  record_id TEXT NOT NULL,
  actor_id INTEGER,
  old_record JSONB,
  new_record JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX audit_history_record ON audit_history(table_name, record_id, id);
CREATE FUNCTION lenog_record_audit() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE before_row JSONB; after_row JSONB;
BEGIN
  IF TG_OP <> 'INSERT' THEN before_row := to_jsonb(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN after_row := to_jsonb(NEW); END IF;
  -- Password hashes and binary attachments must not be duplicated in audit rows.
  before_row := before_row - 'password_hash' - 'data';
  after_row := after_row - 'password_hash' - 'data';
  INSERT INTO public.audit_history(table_name, operation, record_id, actor_id, old_record, new_record)
    VALUES (TG_TABLE_NAME, TG_OP,
      COALESCE(after_row->>'id', before_row->>'id', after_row->>'ticket_id', before_row->>'ticket_id',
        after_row->>'sub', before_row->>'sub'),
      NULLIF(current_setting('lenog.actor_id', true), '')::INTEGER, before_row, after_row);
  RETURN NULL;
END; $$;
CREATE FUNCTION lenog_protect_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'LENOG audit history is append-only'; END; $$;
CREATE TRIGGER protect_audit BEFORE UPDATE OR DELETE OR TRUNCATE ON audit_history
  FOR EACH STATEMENT EXECUTE FUNCTION lenog_protect_audit();
CREATE TRIGGER protect_launch BEFORE UPDATE OR DELETE OR TRUNCATE ON lenog_launch
  FOR EACH STATEMENT EXECUTE FUNCTION lenog_protect_audit();
DO $$ DECLARE item TEXT; BEGIN
  FOREACH item IN ARRAY ARRAY['users','tickets','ticket_events','ticket_comments','ticket_attachments','sso_identities'] LOOP
    EXECUTE format('CREATE TRIGGER lenog_no_truncate BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION lenog_protect_audit()', item);
    EXECUTE format('CREATE TRIGGER lenog_audit AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION lenog_record_audit()', item);
  END LOOP;
END; $$;
CREATE TABLE backup_runs (
  id BIGSERIAL PRIMARY KEY,
  object_key TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  bytes BIGINT NOT NULL,
  verified_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE FUNCTION lenog_retain_ticket() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'LENOG ticket records are retained; close tickets instead'; END; $$;
DO $$ DECLARE item TEXT; BEGIN
  FOREACH item IN ARRAY ARRAY['tickets','ticket_events','ticket_comments','ticket_attachments','submission_receipts'] LOOP
    EXECUTE format('CREATE TRIGGER lenog_retain BEFORE DELETE OR TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION lenog_retain_ticket()', item);
  END LOOP;
END; $$;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
