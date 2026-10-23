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
