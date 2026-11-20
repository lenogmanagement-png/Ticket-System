-- DEVELOPMENT POSTGRESQL ONLY: additive System Focal structure, without seed data.
-- Apply only through an explicitly development-targeted operation.
-- Never execute this file against production or from application startup/build.
-- Production changes must be reviewed and applied through Replit Publishing.
BEGIN;
SET LOCAL search_path = public;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE IF NOT EXISTS system_categories (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  primary_focal_id INTEGER REFERENCES users(id),
  backup_focal_id INTEGER REFERENCES users(id),
  default_queue TEXT NOT NULL DEFAULT 'admin_triage'
    CHECK (default_queue IN ('admin_triage', 'oebt_admin')),
  CHECK (primary_focal_id IS NULL OR backup_focal_id IS NULL
    OR primary_focal_id <> backup_focal_id)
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
  UNIQUE (user_id, event_id, kind)
);

CREATE TABLE IF NOT EXISTS ticket_notification_preferences (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  assignment INTEGER NOT NULL DEFAULT 1 CHECK (assignment IN (0, 1)),
  status INTEGER NOT NULL DEFAULT 1 CHECK (status IN (0, 1))
);

ALTER TABLE users ADD COLUMN IF NOT EXISTS ticketing_scope TEXT NOT NULL DEFAULT 'legacy'
  CHECK (ticketing_scope IN ('legacy', 'system_focal', 'super_admin'));
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS system_category_id TEXT REFERENCES system_categories(id);
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS routing_queue TEXT
  CHECK (routing_queue IN ('admin_triage', 'oebt_admin'));

CREATE INDEX IF NOT EXISTS idx_notifications_user ON ticket_notifications(user_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_system_category_name ON system_categories(LOWER(name));
CREATE INDEX IF NOT EXISTS idx_tickets_system_category ON tickets(system_category_id, status);
CREATE INDEX IF NOT EXISTS idx_tickets_assigned ON tickets(assigned_to, status);

COMMIT;
