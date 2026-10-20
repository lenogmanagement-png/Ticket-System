import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { targetId } from '../launchTarget.js';

// CAPA's connection is explicit and never inferred from Ticketing's connection.
export function independentCapaPostgresUrl(env) {
  if (env.CAPA_DATABASE_URL && env.TICKETING_DEV_CAPA_DATABASE_URL
      && env.CAPA_DATABASE_URL !== env.TICKETING_DEV_CAPA_DATABASE_URL) {
    throw new Error('Conflicting independent CAPA database connections.');
  }
  return env.CAPA_DATABASE_URL || env.TICKETING_DEV_CAPA_DATABASE_URL;
}

export function verifyCapaPostgresTarget(env, database) {
  if (env.NODE_ENV !== 'development' || env.REPLIT_DEPLOYMENT !== '0' || env.TICKETING_DEV_PREVIEW !== '1'
      || env.DATABASE_BACKEND !== 'postgres' || database?.kind !== 'postgres'
      || env.TICKETING_DEV_CAPA_SIMULATOR === '1') throw new Error('Native CAPA PostgreSQL is Development-only; simulator and production targets are forbidden.');
  if (env.LENOG_DATABASE_URL && env.DATABASE_URL && env.LENOG_DATABASE_URL !== env.DATABASE_URL) throw new Error('Ambiguous PostgreSQL targets.');
  const connectionString = env.LENOG_DATABASE_URL || env.DATABASE_URL;
  const fingerprint = targetId(connectionString);
  if (env.CAPA_DEV_POSTGRES_TARGET_ID !== fingerprint) throw new Error('Explicit verified Development PostgreSQL target fingerprint required.');
  return { connectionString, fingerprint };
}

// Native CAPA is deliberately DEV-only until a separately approved release.
export function verifyCapaDevelopmentTarget({ env, root, database }) {
  if (env.DATABASE_BACKEND === 'postgres') return verifyCapaPostgresTarget(env, database);
  const expected = resolve(root, 'data/development/ticketing.db');
  if (env.NODE_ENV !== 'development' || env.REPLIT_DEPLOYMENT !== '0'
      || env.TICKETING_DEV_PREVIEW !== '1' || env.DATABASE_BACKEND !== 'sqlite'
      || env.DATABASE_URL || env.LENOG_DATABASE_URL || env.DATABASE_PATH !== expected
      || database?.kind !== 'sqlite' || database?.storageMode !== 'sqlite') throw new Error('Native CAPA requires the verified isolated Development Preview database.');
  for (const path of [resolve(root), resolve(root, 'data'), resolve(root, 'data/development'), expected]) {
    if (lstatSync(path).isSymbolicLink() || realpathSync(path) !== path) throw new Error('Development target must use canonical, non-symlink paths.');
  }
  if (!statSync(expected).isFile()) throw new Error('Existing development database required.');
  for (const suffix of ['-wal', '-shm']) if (existsSync(expected + suffix) && lstatSync(expected + suffix).isSymbolicLink()) throw new Error('Unsafe development database sidecar.');
  const legacy = resolve(root, 'data/ticketing.db');
  if (existsSync(legacy) && statSync(legacy).dev === statSync(expected).dev && statSync(legacy).ino === statSync(expected).ino) throw new Error('Development and historical databases must be separate files.');
  return expected;
}
