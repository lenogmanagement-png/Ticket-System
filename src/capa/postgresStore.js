import pg from 'pg';
import { AsyncLocalStorage } from 'node:async_hooks';
import { postgresSql } from '../postgresSql.js';
import { verifyCapaPostgresTarget, independentCapaPostgresUrl } from './developmentTarget.js';
import { verifyCapaProductionTarget } from './productionTarget.js';
import { publishedRuntime } from '../ssoDeployment.js';

// Separate CAPA connection: never switches Ticketing, sessions or authentication.
export function createCapaPostgresStore(env) {
  const production = publishedRuntime(env);
  const capaUrl = production ? verifyCapaProductionTarget(env, { kind: 'postgres' }).connectionString : independentCapaPostgresUrl(env);
  if (!capaUrl) throw new Error('Explicit independent CAPA PostgreSQL connection required; Ticketing connection is never used as a fallback.');
  const { connectionString } = production
    ? verifyCapaProductionTarget(env, { kind: 'postgres' })
    : verifyCapaPostgresTarget({ ...env, DATABASE_BACKEND: 'postgres',
      DATABASE_URL: capaUrl, LENOG_DATABASE_URL: undefined }, { kind: 'postgres' });
  const types = new pg.TypeOverrides();
  types.setTypeParser(20, Number);
  types.setTypeParser(1082, value => value);
  const pool = new pg.Pool({ connectionString, types, max: 5, connectionTimeoutMillis: 10000,
    statement_timeout: 10000, options: '-c search_path=public -c synchronous_commit=on' });
  pool.on('error', error => console.error('CAPA database connection error:', error.code || error.name));
  const context = new AsyncLocalStorage();
  const db = {
    kind: 'postgres',
    prepare(sql) {
      const statement = postgresSql(sql);
      // This connection may only write native CAPA tables. Account tables are read-only.
      if (!/^\s*SELECT\b/i.test(statement) && !/^\s*(?:INSERT\s+INTO|UPDATE)\s+capa_(?:records|counter|actions|comments|events|receipts)\b/i.test(statement)) {
        throw new Error('CAPA connection only permits native CAPA writes.');
      }
      const query = async (operation, values) => {
        const returnsId = operation === 'run' && /^\s*INSERT\s+INTO\s+capa_(records|actions|comments|events)\b/i.test(statement);
        const result = await (context.getStore() || pool).query(returnsId ? `${statement} RETURNING id` : statement, values);
        if (operation === 'get') return result.rows[0];
        if (operation === 'all') return result.rows;
        return { changes: result.rowCount, lastInsertRowid: returnsId ? result.rows[0]?.id : undefined };
      };
      return { get: (...values) => query('get', values), all: (...values) => query('all', values), run: (...values) => query('run', values) };
    },
    transaction(callback) {
      return async (...args) => {
        if (context.getStore()) return callback(...args);
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const result = await context.run(client, () => callback(...args));
          await client.query('COMMIT');
          return result;
        } catch (error) { await client.query('ROLLBACK'); throw error; }
        finally { client.release(); }
      };
    },
    close: () => pool.end(),
  };
  return db;
}

// IDs differ between the preserved SQLite and PostgreSQL account stores. Use
// linked SSO identity where present, otherwise the unique existing email identity.
// Roles always come from the currently authenticated Management account.
export function capaIdentityBridge(authDb, capaDb) {
  const mapUser = async user => {
    const links = await authDb.prepare('SELECT issuer, sub FROM sso_identities WHERE user_id=?').all(user.id);
    const matches = new Map();
    for (const link of links) {
      const found = await capaDb.prepare("SELECT u.id FROM users u JOIN sso_identities s ON s.user_id=u.id WHERE s.issuer=? AND s.sub=? AND u.status='active' AND u.deleted_at IS NULL").all(link.issuer, link.sub);
      for (const candidate of found) matches.set(candidate.id, candidate);
    }
    if (!matches.size && !links.length) {
      const found = await capaDb.prepare("SELECT id FROM users WHERE lower(email)=lower(?) AND status='active' AND deleted_at IS NULL").all(user.email);
      for (const candidate of found) matches.set(candidate.id, candidate);
    }
    if (matches.size !== 1) return null;
    return { ...user, id: [...matches.keys()][0] };
  };
  const mappedUsers = async () => {
    const users = await authDb.prepare("SELECT id,name,email,role FROM users WHERE status='active' AND deleted_at IS NULL ORDER BY name,id").all();
    const mapped = (await Promise.all(users.map(mapUser))).filter(Boolean);
    // Never merge two current accounts onto one CAPA actor.
    const counts = new Map();
    for (const user of mapped) counts.set(user.id, (counts.get(user.id) || 0) + 1);
    return mapped.filter(user => counts.get(user.id) === 1);
  };
  const resolveUser = async user => {
    const mapped = await mapUser(user);
    return mapped && (await mappedUsers()).some(candidate => candidate.id === mapped.id) ? mapped : null;
  };
  const listUsers = async () => (await mappedUsers()).map(({ id, name }) => ({ id, name }));
  return { resolveUser, listUsers, activePerson: async id => (await listUsers()).some(user => user.id === id) };
}
