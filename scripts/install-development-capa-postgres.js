// Explicit DEV-only installation. A fingerprint identifies a target; it does not
// prove isolation. Platform/user isolation evidence is required before execution.
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { targetId } from '../src/launchTarget.js';
import { verifyCapaPostgresTarget } from '../src/capa/developmentTarget.js';
import { installCapaPostgresSchema } from '../src/capa/postgresSchema.js';

const args = process.argv.slice(2);
const value = flag => { const index = args.indexOf(flag); return index < 0 ? undefined : args[index + 1]; };
const connectionString = process.env.LENOG_DATABASE_URL || process.env.DATABASE_URL;
const fingerprint = targetId(connectionString);
if (!args.includes('--execute')) {
  console.log(JSON.stringify({ fingerprint, connected: false, schemaApplied: false, isolationVerified: false,
    required: 'Verified isolated Development target, explicit development scope, matching target ID and verified backup file/checksum.' }));
  process.exit(0);
}
if (value('--scope') !== 'development' || value('--target-id') !== fingerprint
    || !args.includes('--isolation-confirmed') || !args.includes('--backup-file') || !args.includes('--backup-sha256')) {
  throw new Error('Refused before connecting: explicit DEV scope, verified isolation, target fingerprint and backup/checksum are required.');
}
const env = { ...process.env, CAPA_DEV_POSTGRES_TARGET_ID: fingerprint };
verifyCapaPostgresTarget(env, { kind: 'postgres' });
const backup = readFileSync(value('--backup-file'));
if (createHash('sha256').update(backup).digest('hex') !== value('--backup-sha256')) throw new Error('Backup checksum mismatch; no database connection was opened.');
const client = new pg.Client({ connectionString, connectionTimeoutMillis: 5000 });
try {
  await client.connect();
  const result = await installCapaPostgresSchema({ client, env });
  console.log(JSON.stringify(result));
} finally { await client.end(); }
