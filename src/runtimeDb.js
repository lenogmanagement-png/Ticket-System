import { databaseIdentity, identityHash } from './databaseIdentity.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { REQUIRED_COLUMNS, OPERATIONAL_COLUMNS, ROUTING_COLUMNS } from './databaseSchema.js';
import { postgresSql } from './postgresSql.js';
import { targetId } from './launchTarget.js';
import { postgresTarget, protectManagedRecords } from './postgresTarget.js';
import { PROTECTED_ADMIN, PROTECTED_PORTAL_IDENTITY, assertProtectedAdminAccess } from './protectedAdmin.js';

const production = process.env.NODE_ENV === 'production'
  || ['1', 'true'].includes(process.env.REPLIT_DEPLOYMENT);
const kind = process.env.DATABASE_BACKEND || (production ? 'postgres' : 'sqlite');
if (!['postgres', 'sqlite'].includes(kind)) throw new Error('Unsupported DATABASE_BACKEND.');

const context = new AsyncLocalStorage();
let pool;
let sqlite;
let storageMode = 'sqlite';
let connectionIdentity = Object.freeze({ source:'DATABASE_PATH', fingerprint:null });
if (kind === 'postgres') {
  const { default: pg } = await import('pg');
  pg.types.setTypeParser(20, Number); // counts and millisecond session expiry
  pg.types.setTypeParser(1700, Number); // aggregate averages
  pg.types.setTypeParser(1082, value => value); // date-only JSON values
  const { connectionString, mode } = postgresTarget(process.env, production);
  storageMode = mode;
  // Capture metadata for this exact pool without changing selection precedence.
  let fingerprint = null;
  try { fingerprint = databaseIdentity(connectionString); } catch { /* CAPA fails closed; Ticketing selection is unchanged. */ }
  connectionIdentity = Object.freeze({ source:process.env.LENOG_DATABASE_URL ? 'LENOG_DATABASE_URL' : 'DATABASE_URL', fingerprint });
  pool = new pg.Pool({ connectionString, max: 10,
    options: '-c search_path=public -c synchronous_commit=on',
    connectionTimeoutMillis: 10000, idleTimeoutMillis: 30000, statement_timeout: 10000 });
  pool.on('error', error => console.error('Database connection error:', error.code || error.name));
} else {
  // SQLite stays available for existing isolated fixtures and recovery tools.
  sqlite = (await import('./db.js')).default;
}

// Serialize SQLite transactions and outside queries. Async callbacks must not
// escape a transaction or interleave another request's writes.
let queue = Promise.resolve();
function sqliteExclusive(operation) {
  if (context.getStore()?.sqliteTransaction) return Promise.resolve().then(operation);
  const work = queue.then(operation);
  queue = work.catch(() => {});
  return work;
}

async function validateProtectedAdminState() {
  const users = await db.prepare('SELECT id, created_at, role, status, deleted_at FROM users WHERE id = ?').all(PROTECTED_ADMIN.id);
  const owner = await db.prepare('SELECT user_id FROM sso_identities WHERE issuer = ? AND sub = ?')
    .get(PROTECTED_PORTAL_IDENTITY.issuer, PROTECTED_PORTAL_IDENTITY.sub);
  // Permit the linked owner to reach verified SSO recovery instead of locking
  // the application out at startup. Startup itself never changes any roles.
  assertProtectedAdminAccess(users.filter(user => user.id !== owner?.user_id));
}

const db = {
  kind,
  storageMode,
  connectionIdentity,
  routingAvailable: false,
  categoryRoutingAvailable: false,
  ticketScopeAvailable: false,
  routingMissing: [],
  async connectionDiagnostic() {
    const diagnostic = { event:'DATABASE_TARGET', backend:kind, environment:production ? 'production' : 'development', ...connectionIdentity };
    if (!pool) return { ...diagnostic, verification:'local_preview' };
    try {
      const { rows } = await pool.query('SELECT current_database() AS database, inet_server_addr()::text AS server, inet_server_port() AS port');
      return { ...diagnostic, connectedIdentity:identityHash(rows[0]), verification:'connected_read_only' };
    } catch { return { ...diagnostic, verification:'diagnostic_unavailable' }; }
  },
  prepare(sql) {
    const query = async (operation, values) => {
      if (storageMode === 'replit-managed') protectManagedRecords(sql);
      if (pool && operation === 'run' && context.getStore()?.actorId && !context.getStore()?.client) {
        return db.transaction(() => query(operation, values))();
      }
      if (sqlite) return sqliteExclusive(() => sqlite.prepare(sql)[operation](...values));
      let statement = postgresSql(sql);
      const returnsId = operation === 'run'
        && /^\s*INSERT\s+INTO\s+(users|tickets|ticket_events|ticket_comments|capa_records|capa_actions|capa_comments|capa_events)\b/i.test(statement);
      if (returnsId && !/\bRETURNING\b/i.test(statement)) statement += ' RETURNING id';
      const client = context.getStore()?.client || pool;
      const result = await client.query(statement, values);
      if (operation === 'get') return result.rows[0];
      if (operation === 'all') return result.rows;
      return { changes: result.rowCount, lastInsertRowid: returnsId ? result.rows[0]?.id : undefined };
    };
    return {
      get: (...values) => query('get', values),
      all: (...values) => query('all', values),
      run: (...values) => query('run', values),
    };
  },
  transaction(callback) {
    return async (...args) => {
      if (context.getStore()?.client || context.getStore()?.sqliteTransaction) return callback(...args);
      if (sqlite) {
        return sqliteExclusive(async () => {
          sqlite.exec('BEGIN IMMEDIATE');
          try {
            const result = await context.run({ sqliteTransaction: true }, () => callback(...args));
            sqlite.exec('COMMIT');
            return result;
          } catch (error) {
            sqlite.exec('ROLLBACK');
            throw error;
          }
        });
      }
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('lenog.actor_id', $1, true)", [String(context.getStore()?.actorId || '')]);
        const result = await context.run({ client }, () => callback(...args));
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    };
  },
  withActor(actorId, callback) {
    return context.run({ ...context.getStore(), actorId }, callback);
  },
  async ready() {
    if (!pool) {
      for (const [table, columns] of Object.entries(OPERATIONAL_COLUMNS)) {
        const present = sqlite.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name);
        if (columns.some(column => !present.includes(column))) throw new Error('Explicit retention schema upgrade required. Startup did not change records.');
      }
      db.routingMissing = Object.entries(ROUTING_COLUMNS).filter(([table, columns]) => {
        const present = sqlite.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name);
        return columns.some(column => !present.includes(column));
      }).map(([table]) => table);
      db.ticketScopeAvailable = !db.routingMissing.includes('users');
      db.categoryRoutingAvailable = db.routingMissing.filter(table => table !== 'users').length === 0;
      db.routingAvailable = db.routingMissing.length === 0;
      await validateProtectedAdminState();
      return;
    }
    if (production && storageMode === 'custom') {
      const { rows: privileges } = await pool.query(`SELECT rolsuper, rolcreatedb, rolcreaterole,
        EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
          AND pg_has_role(current_user, c.relowner, 'MEMBER')) AS owns_tables
        FROM pg_roles WHERE rolname = current_user`);
      if (privileges[0]?.rolsuper || privileges[0]?.rolcreatedb || privileges[0]?.rolcreaterole || privileges[0]?.owns_tables) {
        throw new Error('Production web connections require a restricted, non-owner database role.');
      }
      const { rows: launches } = await pool.query('SELECT launch_id, target_id FROM lenog_launch WHERE singleton = true');
      if (launches[0]?.launch_id !== process.env.LENOG_LAUNCH_ID
          || launches[0]?.target_id !== targetId(process.env.LENOG_DATABASE_URL)) {
        throw new Error('Database does not match the initialized fresh launch. Startup refused.');
      }
      await pool.query('SELECT id, old_record, new_record, actor_id FROM public.audit_history LIMIT 0');
      await pool.query('SELECT id, verified_at, sha256, object_key FROM public.backup_runs LIMIT 0');
      const { rows: safeguards } = await pool.query("SELECT tgname, tgrelid::regclass::text AS relation FROM pg_trigger WHERE NOT tgisinternal AND tgenabled = 'O'");
      for (const table of ['users', 'tickets', 'ticket_events', 'ticket_comments', 'ticket_attachments', 'sso_identities']) {
        if (!safeguards.some(row => row.tgname === 'lenog_audit' && row.relation === table)
            || !safeguards.some(row => row.tgname === 'lenog_no_truncate' && row.relation === table)) {
          throw new Error('Required audit or data-loss safeguards are missing. Startup refused.');
        }
      }
      if (!safeguards.some(row => row.tgname === 'protect_audit' && row.relation === 'audit_history')
          || !safeguards.some(row => row.tgname === 'protect_launch' && row.relation === 'lenog_launch')) {
        throw new Error('Launch/audit protection is missing. Startup refused.');
      }
      for (const table of ['tickets', 'ticket_events', 'ticket_comments', 'ticket_attachments', 'submission_receipts']) {
        if (!safeguards.some(row => row.tgname === 'lenog_retain' && row.relation === table)) {
          throw new Error('Ticket retention safeguard missing. Startup refused.');
        }
      }
    }
    const { rows } = await pool.query(
      "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = current_schema()");
    // Column compatibility alone does not imply durability. Unlogged tables
    // lose their contents after a PostgreSQL crash; temporary tables disappear
    // with their session. Inspect only; never rewrite existing tables on startup.
    const { rows: relations } = await pool.query(`SELECT c.relname, c.relpersistence, c.relkind
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema()`);
    for (const [table, columns] of [...Object.entries(REQUIRED_COLUMNS), ...Object.entries(OPERATIONAL_COLUMNS)]) {
      if (columns.some(column => !rows.some(r => r.table_name === table && r.column_name === column))) {
        throw Object.assign(new Error(`PostgreSQL schema missing required columns in ${table}. Apply the approved schema migration. Startup never changes schema.`), { code: 'DATABASE_SCHEMA_REQUIRED', schemaTable: table });
      }
      const relation = relations.find(row => row.relname === table);
      if (relation?.relpersistence !== 'p' || !['r', 'p'].includes(relation?.relkind)) {
        throw new Error(`PostgreSQL ${table} must be a permanent logged table. Startup refused without changing records.`);
      }
    }
    db.routingMissing = Object.entries(ROUTING_COLUMNS).filter(([table, columns]) => {
      const relation = relations.find(row => row.relname === table);
      return columns.some(column => !rows.some(r => r.table_name === table && r.column_name === column))
        || relation?.relpersistence !== 'p' || !['r', 'p'].includes(relation?.relkind);
    }).map(([table]) => table);
    db.ticketScopeAvailable = !db.routingMissing.includes('users');
    db.categoryRoutingAvailable = db.routingMissing.filter(table => table !== 'users').length === 0;
    db.routingAvailable = db.routingMissing.length === 0;
    await validateProtectedAdminState();
    await pool.query('SELECT 1');
  },
  async close() {
    if (pool) await pool.end();
    else sqlite.close();
  },
};

export default db;
