import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { verifyCapaPostgresTarget } from './developmentTarget.js';

const quote = value => `"${value.replaceAll('"', '""')}"`;
export async function installCapaPostgresSchema({ client, env }) {
  const { connectionString, fingerprint } = verifyCapaPostgresTarget(env, { kind: 'postgres' });
  const databaseName = decodeURIComponent(new URL(connectionString).pathname.slice(1));
  const identity = (await client.query('SELECT current_database() AS name')).rows[0];
  if (identity.name !== databaseName) throw new Error('Connected PostgreSQL database does not match the verified target.');
  await client.query('BEGIN');
  try {
    await client.query("SET LOCAL lock_timeout = '5s'");
    await client.query("SET LOCAL statement_timeout = '30s'");
    // Serialize installers, and hold business rows stable for exact comparison.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('native-capa-schema', 0))");
    const tables = (await client.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows.map(row => row.tablename);
    if (!['users','tickets','ticket_events','ticket_comments','ticket_attachments','sessions','sso_identities'].every(name => tables.includes(name))) {
      throw new Error('Existing LENOG Management schema required; no base tables are installed by this migration.');
    }
    await client.query(`LOCK TABLE ${tables.map(table => `public.${quote(table)}`).join(', ')} IN SHARE MODE`);
    const snapshot = async () => {
      const result = {};
      for (const table of tables) {
        const rows = (await client.query(`SELECT to_jsonb(t)::text AS row FROM public.${quote(table)} t ORDER BY to_jsonb(t)::text`)).rows;
        result[table] = { count: rows.length, sha256: createHash('sha256').update(JSON.stringify(rows)).digest('hex') };
      }
      return result;
    };
    const before = await snapshot();
    await client.query(readFileSync(new URL('../../schema/capa-postgres.sql', import.meta.url), 'utf8'));
    if (JSON.stringify(await snapshot()) !== JSON.stringify(before)) throw new Error('Existing records changed; additive CAPA installation rolled back.');
    await client.query('COMMIT');
    return { fingerprint, preservedTables: before, schema: 'native CAPA PostgreSQL', additive: true };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}
