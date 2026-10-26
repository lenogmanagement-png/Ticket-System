-- Explicit, additive installation into the verified DEV SQLite database only.
CREATE TABLE IF NOT EXISTS capa_v2_counter (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  next_number INTEGER NOT NULL CHECK (next_number > 0)
);
INSERT OR IGNORE INTO capa_v2_counter(singleton, next_number) VALUES (1, 1);
CREATE TABLE IF NOT EXISTS capa_v2_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  capa_no TEXT NOT NULL UNIQUE,
  is_test_data INTEGER NOT NULL DEFAULT 0 CHECK (is_test_data IN (0,1)),
  simulation_key TEXT UNIQUE,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  description TEXT NOT NULL CHECK (length(description) BETWEEN 1 AND 20000),
  capa_type TEXT NOT NULL CHECK (capa_type IN ('Corrective', 'Preventive')),
  department TEXT NOT NULL,
  date_issued TEXT NOT NULL,
  due_date TEXT NOT NULL,
  root_cause TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'Open' CHECK (status IN ('Draft','Open','In Progress','Pending Review','Approved','Closed')),
  created_by INTEGER NOT NULL REFERENCES users(id),
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS capa_v2_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  capa_id INTEGER NOT NULL REFERENCES capa_v2_records(id),
  description TEXT NOT NULL CHECK (length(description) BETWEEN 1 AND 5000),
  assigned_to INTEGER NOT NULL REFERENCES users(id),
  proposal_state TEXT NOT NULL DEFAULT 'Assigned' CHECK (proposal_state IN ('Assigned','Proposed','Withdrawn')),
  proposed_personnel TEXT NOT NULL DEFAULT '',
  proposed_due_date TEXT NOT NULL DEFAULT '',
  proposal_key TEXT NOT NULL DEFAULT '',
  due_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending','In Progress','Completed')),
  progress INTEGER NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  completion_note TEXT NOT NULL DEFAULT '',
  evidence_url TEXT NOT NULL DEFAULT '',
  evidence_exception TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK ((status = 'Completed' AND progress = 100 AND length(completion_note) > 0 AND (length(evidence_url) > 0 OR length(evidence_exception) > 0)) OR (status != 'Completed' AND progress < 100))
);
CREATE TABLE IF NOT EXISTS capa_v2_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  capa_id INTEGER NOT NULL REFERENCES capa_v2_records(id),
  author_id INTEGER NOT NULL REFERENCES users(id),
  body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 5000),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS capa_v2_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  capa_id INTEGER NOT NULL REFERENCES capa_v2_records(id),
  actor_id INTEGER NOT NULL REFERENCES users(id),
  action TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS capa_v2_receipts (
  user_id INTEGER NOT NULL REFERENCES users(id),
  request_key TEXT NOT NULL,
  operation TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  resource_id INTEGER NOT NULL,
  PRIMARY KEY(user_id, request_key)
);
CREATE INDEX IF NOT EXISTS idx_capa_v2_owner ON capa_v2_records(created_by, id DESC);
CREATE INDEX IF NOT EXISTS idx_capa_v2_status ON capa_v2_records(status, id DESC);
CREATE INDEX IF NOT EXISTS idx_capa_v2_actions_record ON capa_v2_actions(capa_id, id);
CREATE INDEX IF NOT EXISTS idx_capa_v2_actions_owner ON capa_v2_actions(assigned_to, capa_id);
CREATE INDEX IF NOT EXISTS idx_capa_v2_comments_record ON capa_v2_comments(capa_id, id);
CREATE INDEX IF NOT EXISTS idx_capa_v2_events_record ON capa_v2_events(capa_id, id);
CREATE TRIGGER IF NOT EXISTS capa_v2_events_append_only BEFORE UPDATE ON capa_v2_events BEGIN SELECT RAISE(ABORT, 'CAPA audit history is append-only'); END;
CREATE TRIGGER IF NOT EXISTS capa_v2_events_no_delete BEFORE DELETE ON capa_v2_events BEGIN SELECT RAISE(ABORT, 'CAPA audit history is retained'); END;
CREATE TRIGGER IF NOT EXISTS capa_v2_records_no_delete BEFORE DELETE ON capa_v2_records BEGIN SELECT RAISE(ABORT, 'CAPA records are retained'); END;
CREATE TRIGGER IF NOT EXISTS capa_v2_actions_no_delete BEFORE DELETE ON capa_v2_actions BEGIN SELECT RAISE(ABORT, 'CAPA actions are retained'); END;
CREATE TRIGGER IF NOT EXISTS capa_v2_comments_no_delete BEFORE DELETE ON capa_v2_comments BEGIN SELECT RAISE(ABORT, 'CAPA comments are retained'); END;
CREATE TRIGGER IF NOT EXISTS capa_v2_receipts_no_delete BEFORE DELETE ON capa_v2_receipts BEGIN SELECT RAISE(ABORT, 'CAPA receipts are retained'); END;
CREATE TRIGGER IF NOT EXISTS capa_v2_number_immutable BEFORE UPDATE OF capa_no ON capa_v2_records WHEN NEW.capa_no != OLD.capa_no BEGIN SELECT RAISE(ABORT, 'CAPA numbers are immutable'); END;

-- Additive report metadata only. No existing record, action, user or session is rewritten.
-- Apply to Development; Replit Publishing synchronizes the managed schema.
CREATE TABLE IF NOT EXISTS capa_v2_report_details (
  capa_id INTEGER PRIMARY KEY REFERENCES capa_v2_records(id),
  fields_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS capa_v2_action_types (
  action_id INTEGER PRIMARY KEY REFERENCES capa_v2_actions(id),
  action_type TEXT NOT NULL CHECK (action_type IN ('Corrective','Preventive'))
);
CREATE TABLE IF NOT EXISTS capa_v2_issued_reports (
  capa_id INTEGER NOT NULL REFERENCES capa_v2_records(id),
  record_version INTEGER NOT NULL,
  issued_by INTEGER NOT NULL REFERENCES users(id),
  issued_at TEXT NOT NULL,
  issue_event TEXT NOT NULL CHECK (issue_event IN ('approve','close')),
  template_document TEXT NOT NULL,
  pdf_base64 TEXT NOT NULL,
  PRIMARY KEY(capa_id,record_version)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_capa_v2_proposal_key ON capa_v2_actions(capa_id, proposal_key) WHERE proposal_key <> '';

-- Development-only manual numbering. No business rows or references are rewritten.
DROP INDEX IF EXISTS idx_capa_v2_number_key;
CREATE UNIQUE INDEX idx_capa_v2_number_key ON capa_v2_records((CASE WHEN capa_no <> '' AND capa_no NOT GLOB '*[^0-9]*' THEN 'official:' || ltrim(capa_no,'0') WHEN capa_no GLOB 'CAPA-V2-[0-9]*' THEN 'historical:' || ltrim(substr(capa_no,9),'0') WHEN capa_no GLOB 'CAPA-[0-9]*' THEN 'historical:' || ltrim(substr(capa_no,6),'0') ELSE 'reference:' || capa_no END));
DROP TRIGGER IF EXISTS capa_v2_number_immutable;
CREATE TRIGGER capa_v2_number_immutable BEFORE UPDATE OF capa_no ON capa_v2_records
WHEN NEW.capa_no != OLD.capa_no AND (OLD.status != 'Draft' OR (OLD.capa_no NOT LIKE 'DRAFT-%' AND OLD.capa_no GLOB '*[^0-9]*'))
BEGIN SELECT RAISE(ABORT, 'Finalized CAPA numbers are immutable'); END;
CREATE TRIGGER IF NOT EXISTS capa_v2_number_required_insert BEFORE INSERT ON capa_v2_records
WHEN NEW.status != 'Draft' AND NEW.capa_no LIKE 'DRAFT-%'
BEGIN SELECT RAISE(ABORT, 'A CAPA number is required for submission'); END;
CREATE TRIGGER IF NOT EXISTS capa_v2_number_required_submit BEFORE UPDATE OF status ON capa_v2_records
WHEN NEW.status != 'Draft' AND NEW.capa_no LIKE 'DRAFT-%'
BEGIN SELECT RAISE(ABORT, 'A CAPA number is required for submission'); END;
