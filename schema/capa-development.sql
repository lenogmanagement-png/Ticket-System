-- Explicit, additive installation into the verified DEV SQLite database only.
CREATE TABLE IF NOT EXISTS capa_counter (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  next_number INTEGER NOT NULL CHECK (next_number > 0)
);
INSERT OR IGNORE INTO capa_counter(singleton, next_number) VALUES (1, 1);
CREATE TABLE IF NOT EXISTS capa_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  capa_no TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  description TEXT NOT NULL CHECK (length(description) BETWEEN 1 AND 20000),
  capa_type TEXT NOT NULL CHECK (capa_type IN ('Corrective', 'Preventive')),
  department TEXT NOT NULL,
  date_issued TEXT NOT NULL,
  due_date TEXT NOT NULL,
  root_cause TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'Open' CHECK (status IN ('Open','In Progress','Pending Review','Approved','Closed')),
  created_by INTEGER NOT NULL REFERENCES users(id),
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS capa_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  capa_id INTEGER NOT NULL REFERENCES capa_records(id),
  description TEXT NOT NULL CHECK (length(description) BETWEEN 1 AND 5000),
  assigned_to INTEGER NOT NULL REFERENCES users(id),
  due_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending','In Progress','Completed')),
  progress INTEGER NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  completion_note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK ((status = 'Completed' AND progress = 100 AND length(completion_note) > 0) OR (status != 'Completed' AND progress < 100))
);
CREATE TABLE IF NOT EXISTS capa_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  capa_id INTEGER NOT NULL REFERENCES capa_records(id),
  author_id INTEGER NOT NULL REFERENCES users(id),
  body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 5000),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS capa_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  capa_id INTEGER NOT NULL REFERENCES capa_records(id),
  actor_id INTEGER NOT NULL REFERENCES users(id),
  action TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS capa_receipts (
  user_id INTEGER NOT NULL REFERENCES users(id),
  request_key TEXT NOT NULL,
  operation TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  resource_id INTEGER NOT NULL,
  PRIMARY KEY(user_id, request_key)
);
CREATE INDEX IF NOT EXISTS idx_capa_owner ON capa_records(created_by, id DESC);
CREATE INDEX IF NOT EXISTS idx_capa_status ON capa_records(status, id DESC);
CREATE INDEX IF NOT EXISTS idx_capa_actions_record ON capa_actions(capa_id, id);
CREATE INDEX IF NOT EXISTS idx_capa_actions_owner ON capa_actions(assigned_to, capa_id);
CREATE INDEX IF NOT EXISTS idx_capa_comments_record ON capa_comments(capa_id, id);
CREATE INDEX IF NOT EXISTS idx_capa_events_record ON capa_events(capa_id, id);
CREATE TRIGGER IF NOT EXISTS capa_events_append_only BEFORE UPDATE ON capa_events BEGIN SELECT RAISE(ABORT, 'CAPA audit history is append-only'); END;
CREATE TRIGGER IF NOT EXISTS capa_events_no_delete BEFORE DELETE ON capa_events BEGIN SELECT RAISE(ABORT, 'CAPA audit history is retained'); END;
CREATE TRIGGER IF NOT EXISTS capa_records_no_delete BEFORE DELETE ON capa_records BEGIN SELECT RAISE(ABORT, 'CAPA records are retained'); END;
CREATE TRIGGER IF NOT EXISTS capa_actions_no_delete BEFORE DELETE ON capa_actions BEGIN SELECT RAISE(ABORT, 'CAPA actions are retained'); END;
CREATE TRIGGER IF NOT EXISTS capa_comments_no_delete BEFORE DELETE ON capa_comments BEGIN SELECT RAISE(ABORT, 'CAPA comments are retained'); END;
CREATE TRIGGER IF NOT EXISTS capa_receipts_no_delete BEFORE DELETE ON capa_receipts BEGIN SELECT RAISE(ABORT, 'CAPA receipts are retained'); END;
CREATE TRIGGER IF NOT EXISTS capa_number_immutable BEFORE UPDATE OF capa_no ON capa_records WHEN NEW.capa_no != OLD.capa_no BEGIN SELECT RAISE(ABORT, 'CAPA numbers are immutable'); END;
