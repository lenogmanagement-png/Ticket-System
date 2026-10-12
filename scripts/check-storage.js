import Database from 'better-sqlite3';
import { fileURLToPath } from 'node:url';
import { storageConfig } from '../src/storageConfig.js';
import { validateDatabaseSchema } from '../src/databaseSchema.js';

let db;
if ((process.env.DATABASE_BACKEND || 'postgres') === 'postgres') {
  process.env.DATABASE_BACKEND = 'postgres';
  try {
    db = (await import('../src/runtimeDb.js')).default;
    await db.ready();
    const { tickets } = await db.prepare('SELECT count(*) AS tickets FROM tickets').get();
    console.log(JSON.stringify({ status: 'ok', backend: 'postgres', storageMode: db.storageMode, tickets,
      schema: 'compatible', readonly: true,
      environment: process.env.NODE_ENV === 'production' || ['1', 'true'].includes(process.env.REPLIT_DEPLOYMENT)
        ? 'production' : 'development' }));
    console.log('PostgreSQL does not require DATABASE_PATH or SQLITE_STORAGE_MODE. This check verifies only the connected database.');
  } catch (error) {
    console.error('PostgreSQL storage check failed:', error.code || error.message);
    console.error('For Replit-managed storage apply the development schema, then publish. Custom databases use the guarded preservation tools. No production migrations were run.');
    process.exitCode = 1;
  } finally {
    await db?.close();
  }
} else {
try {
  // Always check production requirements, even when invoked from Preview.
  const { databasePath } = storageConfig({ ...process.env, NODE_ENV: 'production' },
    fileURLToPath(new URL('../data/ticketing.db', import.meta.url)));
  db = new Database(databasePath, { readonly: true, fileMustExist: true });
  db.pragma('query_only = ON');
  validateDatabaseSchema(db);
  const integrity = db.pragma('quick_check');
  if (integrity.length !== 1 || integrity[0].quick_check !== 'ok') {
    throw new Error('Database integrity check failed. Preserve the database and investigate before publishing.');
  }
  if (db.pragma('foreign_key_check').length) {
    throw new Error('Database contains broken foreign keys. Preserve the database and investigate before publishing.');
  }
  const { tickets } = db.prepare('SELECT count(*) AS tickets FROM tickets').get();
  console.log(JSON.stringify({ status: 'ok', databasePath, tickets, schema: 'compatible', readonly: true }));
  console.log('Storage mode is declared by configuration. Confirm the production volume is persistent and the app uses one instance.');
} catch (error) {
  console.error(`Production storage check failed: ${error.message}`);
  console.error('Configure DATABASE_PATH as the absolute path to the existing production database.');
  console.error('Set SQLITE_STORAGE_MODE=durable-single-instance only after verifying a persistent volume and one app instance.');
  console.error('Run this check in the production environment. No database was created, migrated or seeded.');
  process.exitCode = 1;
} finally {
  db?.close();
}
}
