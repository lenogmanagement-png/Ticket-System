-- Base schema for isolated development fixtures and the guarded fresh initializer.
-- Never apply this directly to an existing production database.
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'personnel', 'admin')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('pending', 'active', 'rejected')),
  reviewed_by INTEGER REFERENCES users(id) DEFERRABLE INITIALLY DEFERRED,
  reviewed_at TEXT,
  deleted_at TEXT,
  created_at TEXT NOT NULL DEFAULT to_char(timezone('UTC', CURRENT_TIMESTAMP), 'YYYY-MM-DD HH24:MI:SS'),
  department TEXT,
  portal_user_id TEXT,
  portal_synced_at TEXT,
  ticketing_scope TEXT NOT NULL DEFAULT 'legacy' CHECK (ticketing_scope IN ('legacy','system_focal','super_admin'))
);
CREATE TABLE IF NOT EXISTS tickets (
  id SERIAL PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'New' CHECK (status IN ('New', 'Acknowledged', 'In Progress', 'Done', 'Closed')),
  created_by INTEGER NOT NULL REFERENCES users(id),
  assigned_to INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT to_char(timezone('UTC', CURRENT_TIMESTAMP), 'YYYY-MM-DD HH24:MI:SS'),
  updated_at TEXT NOT NULL DEFAULT to_char(timezone('UTC', CURRENT_TIMESTAMP), 'YYYY-MM-DD HH24:MI:SS'),
  location TEXT,
  department TEXT,
  category TEXT NOT NULL DEFAULT 'General',
  priority TEXT NOT NULL DEFAULT 'Medium',
  completed_at TEXT,
  completed_by INTEGER REFERENCES users(id),
  resolution_note TEXT
);
CREATE TABLE IF NOT EXISTS ticket_events (
  id SERIAL PRIMARY KEY,
  ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT NOT NULL,
  actor_id INTEGER REFERENCES users(id),
  note TEXT,
  created_at TEXT NOT NULL DEFAULT to_char(timezone('UTC', CURRENT_TIMESTAMP), 'YYYY-MM-DD HH24:MI:SS')
);
CREATE TABLE IF NOT EXISTS ticket_comments (
  id SERIAL PRIMARY KEY,
  ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  author_id INTEGER NOT NULL REFERENCES users(id),
  body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 5000),
  created_at TEXT NOT NULL DEFAULT to_char(timezone('UTC', CURRENT_TIMESTAMP), 'YYYY-MM-DD HH24:MI:SS')
);
CREATE TABLE IF NOT EXISTS ticket_attachments (
  ticket_id INTEGER PRIMARY KEY REFERENCES tickets(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'application/pdf')),
  size INTEGER NOT NULL CHECK (size > 0 AND size <= 5242880),
  data BYTEA NOT NULL
);
CREATE TABLE IF NOT EXISTS sso_identities (
  issuer TEXT NOT NULL,
  sub TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT to_char(timezone('UTC', CURRENT_TIMESTAMP), 'YYYY-MM-DD HH24:MI:SS'),
  PRIMARY KEY (issuer, sub)
);
CREATE TABLE IF NOT EXISTS sessions (
  sid TEXT PRIMARY KEY,
  expires BIGINT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets(status);
CREATE INDEX IF NOT EXISTS idx_tickets_created_by ON tickets(created_by);
CREATE INDEX IF NOT EXISTS idx_events_ticket ON ticket_events(ticket_id);
CREATE INDEX IF NOT EXISTS idx_comments_ticket ON ticket_comments(ticket_id, id);
CREATE INDEX IF NOT EXISTS idx_sso_identities_user ON sso_identities(user_id);
CREATE TABLE IF NOT EXISTS submission_receipts (
  user_id INTEGER NOT NULL REFERENCES users(id),
  submission_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  ticket_id INTEGER NOT NULL REFERENCES tickets(id),
  PRIMARY KEY (user_id, submission_key)
);
CREATE TABLE IF NOT EXISTS login_attempts (
  bucket TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL,
  expires BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tickets_updated ON tickets(updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires);
CREATE INDEX IF NOT EXISTS idx_login_attempts_expires ON login_attempts(expires);

-- System category configuration, inbox and nullable historical ticket mapping.
CREATE TABLE IF NOT EXISTS system_categories (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  primary_focal_id INTEGER REFERENCES users(id),
  backup_focal_id INTEGER REFERENCES users(id),
  default_queue TEXT NOT NULL DEFAULT 'admin_triage' CHECK (default_queue IN ('admin_triage', 'oebt_admin')),
  CHECK (primary_focal_id IS NULL OR backup_focal_id IS NULL OR primary_focal_id <> backup_focal_id)
);
CREATE TABLE IF NOT EXISTS system_category_events (
  id TEXT PRIMARY KEY,
  category_id TEXT NOT NULL REFERENCES system_categories(id),
  actor_id INTEGER REFERENCES users(id),
  before_config TEXT,
  after_config TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT to_char(timezone('UTC', CURRENT_TIMESTAMP), 'YYYY-MM-DD HH24:MI:SS')
);
CREATE TABLE IF NOT EXISTS ticket_notifications (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  ticket_id INTEGER NOT NULL REFERENCES tickets(id),
  event_id INTEGER NOT NULL REFERENCES ticket_events(id),
  kind TEXT NOT NULL CHECK (kind IN ('assignment', 'status')),
  message TEXT NOT NULL,
  read_at TEXT,
  created_at TEXT NOT NULL DEFAULT to_char(timezone('UTC', CURRENT_TIMESTAMP), 'YYYY-MM-DD HH24:MI:SS'),
  UNIQUE(user_id, event_id, kind)
);
CREATE TABLE IF NOT EXISTS ticket_notification_preferences (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  assignment INTEGER NOT NULL DEFAULT 1 CHECK (assignment IN (0, 1)),
  status INTEGER NOT NULL DEFAULT 1 CHECK (status IN (0, 1))
);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON ticket_notifications(user_id, created_at);
INSERT INTO system_categories(id,name,default_queue) VALUES ('project-hub','Project Hub','admin_triage') ON CONFLICT(id) DO NOTHING;
INSERT INTO system_categories(id,name,default_queue) VALUES ('hse','HSE Management System','admin_triage') ON CONFLICT(id) DO NOTHING;
INSERT INTO system_categories(id,name,default_queue) VALUES ('hr','HR Management System','admin_triage') ON CONFLICT(id) DO NOTHING;
INSERT INTO system_categories(id,name,default_queue) VALUES ('crm','CRM Management System','admin_triage') ON CONFLICT(id) DO NOTHING;
INSERT INTO system_categories(id,name,default_queue) VALUES ('odos','Operations System (ODOS)','admin_triage') ON CONFLICT(id) DO NOTHING;
INSERT INTO system_categories(id,name,default_queue) VALUES ('tms','Ticket Management System (TMS)','admin_triage') ON CONFLICT(id) DO NOTHING;
INSERT INTO system_categories(id,name,default_queue) VALUES ('los','LENOG Operating System (LOS)','admin_triage') ON CONFLICT(id) DO NOTHING;
INSERT INTO system_categories(id,name,default_queue) VALUES ('fms','FMS Management System','admin_triage') ON CONFLICT(id) DO NOTHING;
INSERT INTO system_categories(id,name,default_queue) VALUES ('general-it','Other / General IT','oebt_admin') ON CONFLICT(id) DO NOTHING;

UPDATE system_categories SET primary_focal_id = (
  SELECT MIN(id) FROM users WHERE status = 'active' AND deleted_at IS NULL
    AND LOWER(email) = 'isaac@lenog.com.my'
  HAVING COUNT(*) = 1
) WHERE id = 'project-hub' AND primary_focal_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM system_category_events WHERE category_id = 'project-hub');

ALTER TABLE tickets ADD COLUMN IF NOT EXISTS system_category_id TEXT REFERENCES system_categories(id);
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS routing_queue TEXT CHECK (routing_queue IN ('admin_triage', 'oebt_admin'));
CREATE INDEX IF NOT EXISTS idx_tickets_system_category ON tickets(system_category_id, status);
CREATE INDEX IF NOT EXISTS idx_tickets_assigned ON tickets(assigned_to, status);

INSERT INTO system_category_events(id, category_id, actor_id, before_config, after_config)
SELECT 'initial:' || id, id, NULL, NULL,
  '{"source":"initial installation","primary_focal_id":' || COALESCE(CAST(primary_focal_id AS TEXT), 'null') || ',"default_queue":"' || default_queue || '"}'
FROM system_categories WHERE NOT EXISTS (SELECT 1 FROM system_category_events e WHERE e.category_id = system_categories.id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_system_category_name ON system_categories(LOWER(name));
