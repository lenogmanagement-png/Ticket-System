import Database from 'better-sqlite3';
import { readFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { developmentPreviewConfig } from '../src/developmentPreview.js';
import { verifyCapaDevelopmentTarget } from '../src/capa/developmentTarget.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { environment: env } = developmentPreviewConfig(process.env, root);
const path = verifyCapaDevelopmentTarget({ env, root, database: { kind: 'sqlite', storageMode: 'sqlite' } });
const db = new Database(path, { fileMustExist: true });
db.pragma('foreign_keys = ON');
const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'capa_%' ORDER BY name").all().map(row => row.name).filter(name => name !== 'sessions');
const snapshot = () => createHash('sha256').update(JSON.stringify(tables.map(table => db.prepare(`SELECT * FROM "${table}" ORDER BY 1`).all()))).digest('hex');
const before = snapshot();
mkdirSync(resolve(root, 'backups'), { recursive: true });
const backup = resolve(root, 'backups', `before-native-capa-${Date.now()}.db`);
await db.backup(backup);
db.transaction(() => {
  db.exec(readFileSync(resolve(root, 'schema/capa-development.sql'), 'utf8'));
  if (snapshot() !== before) throw new Error('Preserved business-record verification failed; schema transaction rolled back.');
})();
console.log(JSON.stringify({ database: path, isolation: 'verified local DEV SQLite; no PostgreSQL connection', backup, preservedBusinessRecordsSha256: before, nativeRecordCount: db.prepare('SELECT count(*) AS n FROM capa_records').get().n }));
db.close();
