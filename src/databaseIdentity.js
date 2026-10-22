import { createHash } from 'node:crypto';
import pg from 'pg';

export const identityHash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Parse exactly as the installed PostgreSQL driver does, including query-string
// host/port/database overrides. No connection is opened; never return raw values.
function connectionParts(connectionString) {
  try {
    if (!connectionString) throw new Error();
    const url = new URL(connectionString);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.pathname.slice(1)) throw new Error();
    const { host, port, database } = new pg.Client({ connectionString }).connectionParameters;
    if (!host || !database || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error();
    return { host: host.toLowerCase(), port, database };
  } catch {
    throw Object.assign(new Error('Database identity is unavailable; connection values were withheld.'), { code:'DATABASE_IDENTITY_UNAVAILABLE' });
  }
}

export function databaseIdentity(connectionString) {
  return identityHash(connectionParts(connectionString));
}
export function editorDatabaseTarget(connectionString) {
  return connectionParts(connectionString).host === 'helium';
}
