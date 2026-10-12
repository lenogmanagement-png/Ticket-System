import { isAbsolute, resolve } from 'node:path';

export function storageConfig(env, defaultPath) {
  const production = env.NODE_ENV === 'production' || ['1', 'true'].includes(env.REPLIT_DEPLOYMENT);
  if (production && (!env.DATABASE_PATH || !isAbsolute(env.DATABASE_PATH))) {
    throw new Error('Production requires DATABASE_PATH pointing to the existing SQLite database on durable storage. No database was created.');
  }
  if (production && env.SQLITE_STORAGE_MODE !== 'durable-single-instance') {
    throw new Error('Production SQLite requires SQLITE_STORAGE_MODE=durable-single-instance after verifying a persistent volume and a single app instance. Container-local SQLite is unsafe across deployments.');
  }
  return { production, databasePath: resolve(env.DATABASE_PATH || defaultPath) };
}
