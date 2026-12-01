-- Additive migration. Apply only to a verified target after deployment approval.
BEGIN;
SELECT pg_advisory_xact_lock(hashtext('lenog-system-categories-v1'));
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

COMMIT;
