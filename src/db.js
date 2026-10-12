import Database from 'better-sqlite3';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { existsSync, mkdirSync } from 'fs';
import { storageConfig } from './storageConfig.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const { production, databasePath } = storageConfig(process.env, join(__dirname, '..', 'data', 'ticketing.db'));
const existing = existsSync(databasePath);
if (!existing && production) {
  throw new Error('Configured production database does not exist. Startup refused; no database was created.');
}
if (!existing) mkdirSync(dirname(databasePath), { recursive: true });

const db = new Database(databasePath, { fileMustExist: existing || production });
db.pragma('foreign_keys = ON');

// Initialize only a new development/test database. Existing databases are never
// migrated or backfilled on restart; upgrades require a separately approved step.
if (!existing) {
db.exec(`
  CREATE TABLE IF NOT EXISTS sessions (
    sid TEXT PRIMARY KEY,
    expires INTEGER NOT NULL,
    data TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    name          TEXT NOT NULL,
    email         TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role          TEXT NOT NULL CHECK (role IN ('user', 'personnel', 'admin')),
    -- Self-registered accounts start 'pending' until an admin approves them.
    status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('pending', 'active', 'rejected')),
    reviewed_by   INTEGER REFERENCES users(id),
    reviewed_at   TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS tickets (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    title         TEXT NOT NULL,
    description   TEXT NOT NULL,
    status        TEXT NOT NULL DEFAULT 'New'
                    CHECK (status IN ('New', 'Acknowledged', 'In Progress', 'Done', 'Closed')),
    created_by    INTEGER NOT NULL REFERENCES users(id),
    assigned_to   INTEGER REFERENCES users(id),
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_tickets_status     ON tickets(status);
  CREATE INDEX IF NOT EXISTS idx_tickets_created_by ON tickets(created_by);

  -- Append-only audit trail: one row per thing that happened to a ticket.
  CREATE TABLE IF NOT EXISTS ticket_events (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id     INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    action        TEXT NOT NULL,
    from_status   TEXT,
    to_status     TEXT NOT NULL,
    actor_id      INTEGER REFERENCES users(id),
    note          TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_events_ticket ON ticket_events(ticket_id);

  CREATE TABLE IF NOT EXISTS ticket_comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
    author_id INTEGER NOT NULL REFERENCES users(id),
    body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 5000),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_comments_ticket ON ticket_comments(ticket_id, id);

  CREATE TABLE IF NOT EXISTS ticket_attachments (
    ticket_id INTEGER PRIMARY KEY REFERENCES tickets(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    mime_type TEXT NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png')),
    size INTEGER NOT NULL CHECK (size > 0 AND size <= 5242880),
    data BLOB NOT NULL
  );

  -- Links a local account to an external OpenID Connect identity (Lenog SSO).
  -- (issuer, sub) is the permanent key; email is only used for first-time linking.
  CREATE TABLE IF NOT EXISTS sso_identities (
    issuer     TEXT NOT NULL,
    sub        TEXT NOT NULL,
    user_id    INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (issuer, sub)
  );

  CREATE INDEX IF NOT EXISTS idx_sso_identities_user ON sso_identities(user_id);
`);

// ---------- migrations for databases created before these columns existed ----------
const ticketCols = new Set(db.prepare('PRAGMA table_info(tickets)').all().map((c) => c.name));
const addColumn = (name, ddl) => {
  if (!ticketCols.has(name)) db.exec(`ALTER TABLE tickets ADD COLUMN ${name} ${ddl}`);
};
addColumn('location',        'TEXT'); // free-text location (older tickets only)
addColumn('department',      'TEXT');
addColumn('category',        "TEXT NOT NULL DEFAULT 'General'");
addColumn('priority',        "TEXT NOT NULL DEFAULT 'Medium'");
addColumn('completed_at',    'TEXT');
addColumn('completed_by',    'INTEGER REFERENCES users(id)');
addColumn('resolution_note', 'TEXT');

// Accounts that existed before approval was introduced stay active.
const userCols = new Set(db.prepare('PRAGMA table_info(users)').all().map((c) => c.name));
if (!userCols.has('status')) {
  db.exec(`ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active'
             CHECK (status IN ('pending', 'active', 'rejected'))`);
}
if (!userCols.has('reviewed_by')) db.exec('ALTER TABLE users ADD COLUMN reviewed_by INTEGER REFERENCES users(id)');
if (!userCols.has('reviewed_at')) db.exec('ALTER TABLE users ADD COLUMN reviewed_at TEXT');
// Retain account records for ticket ownership and history after deletion.
if (!userCols.has('deleted_at')) db.exec('ALTER TABLE users ADD COLUMN deleted_at TEXT');
// Optional Portal profile fields; existing account ids and roles are retained.
for (const field of ['department', 'portal_user_id', 'portal_synced_at']) {
  if (!userCols.has(field)) db.exec(`ALTER TABLE users ADD COLUMN ${field} TEXT`);
}

// Backfill: tickets that predate the event log get a "submit" event, and tickets
// already Done/Closed get a best-effort completion record (their last update time).
db.transaction(() => {
  db.exec(`
    INSERT INTO ticket_events (ticket_id, action, from_status, to_status, actor_id, note, created_at)
    SELECT t.id, 'submit', NULL, 'New', t.created_by, NULL, t.created_at
    FROM tickets t
    WHERE NOT EXISTS (SELECT 1 FROM ticket_events e WHERE e.ticket_id = t.id);

    UPDATE tickets
       SET completed_at = updated_at,
           completed_by = assigned_to
     WHERE status IN ('Done', 'Closed') AND completed_at IS NULL;
  `);
})();
}

// Fail clearly on a wrong or old database instead of serving an empty dashboard
// or silently changing its schema. These checks only inspect schema metadata.
const requiredColumns = {
  users: ['id', 'name', 'email', 'password_hash', 'role', 'status', 'reviewed_by', 'reviewed_at', 'deleted_at', 'created_at', 'department', 'portal_user_id', 'portal_synced_at'],
  tickets: ['id', 'title', 'description', 'status', 'created_by', 'assigned_to', 'created_at', 'updated_at', 'location', 'department', 'category', 'priority', 'completed_at', 'completed_by', 'resolution_note'],
  ticket_events: ['id', 'ticket_id', 'action', 'from_status', 'to_status', 'actor_id', 'note', 'created_at'],
  ticket_comments: ['id', 'ticket_id', 'author_id', 'body', 'created_at'],
  ticket_attachments: ['ticket_id', 'name', 'mime_type', 'size', 'data'],
  sso_identities: ['issuer', 'sub', 'user_id', 'created_at'],
  sessions: ['sid', 'expires', 'data'],
};
for (const [table, columns] of Object.entries(requiredColumns)) {
  const present = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
  if (columns.some(column => !present.has(column))) {
    db.close();
    throw new Error(`Database schema is incompatible: ${table}. Startup refused without changing records or applying migrations.`);
  }
}
db.pragma('journal_mode = WAL');
db.pragma('synchronous = FULL');

export default db;
