-- Ticketing System: live SQLite schema as it exists after all automatic migrations in src/db.js
-- Extracted read-only from data/ticketing.db on 2026-10-06. Schema only, no data.
-- Note: columns added by ALTER TABLE appear at the end of each CREATE TABLE.

PRAGMA foreign_keys = ON;

CREATE TABLE sessions (
    sid     TEXT PRIMARY KEY,
    expires INTEGER NOT NULL,
    data    TEXT NOT NULL
  );

CREATE TABLE ticket_attachments (
    ticket_id INTEGER PRIMARY KEY REFERENCES tickets(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png')),
    size INTEGER NOT NULL CHECK (size > 0 AND size <= 5242880),
    data BLOB NOT NULL
  );

CREATE TABLE ticket_events (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id     INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    action        TEXT NOT NULL,
    from_status   TEXT,
    to_status     TEXT NOT NULL,
    actor_id      INTEGER REFERENCES users(id),
    note          TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

CREATE TABLE tickets (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    title         TEXT NOT NULL,
    description   TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'New'
                    CHECK (status IN ('New', 'Acknowledged', 'In Progress', 'Done', 'Closed')),
    created_by    INTEGER NOT NULL REFERENCES users(id),
    assigned_to   INTEGER REFERENCES users(id),
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
  , location TEXT, category TEXT NOT NULL DEFAULT 'General', priority TEXT NOT NULL DEFAULT 'Medium', completed_at TEXT, completed_by INTEGER REFERENCES users(id), resolution_note TEXT, department TEXT);

CREATE TABLE users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    name          TEXT NOT NULL,
    email         TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role          TEXT NOT NULL CHECK (role IN ('user', 'personnel', 'admin')),
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  , status TEXT NOT NULL DEFAULT 'active'
             CHECK (status IN ('pending', 'active', 'rejected')), reviewed_by INTEGER REFERENCES users(id), reviewed_at TEXT, deleted_at TEXT);

CREATE INDEX idx_events_ticket ON ticket_events(ticket_id);

CREATE INDEX idx_tickets_created_by ON tickets(created_by);

CREATE INDEX idx_tickets_status     ON tickets(status);

