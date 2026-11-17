// This installer never reads DATABASE_URL and only opens the isolated Preview file.
import Database from 'better-sqlite3';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, lstatSync } from 'node:fs';
import { SYSTEM_CATEGORY_SQL } from '../src/systemCategorySchema.js';

if (process.env.NODE_ENV === 'production' || ['1','true'].includes(process.env.REPLIT_DEPLOYMENT)) throw new Error('Development only.');
const root = fileURLToPath(new URL('../', import.meta.url));
const path = resolve(root, 'data/development/ticketing.db');
if (process.argv.slice(2).join(' ') !== '--execute') {
  console.log('Plan: back up isolated data/development/ticketing.db, add system routing schema, preserve every existing ticket and history. Run with --execute to apply. No production connection.');
  process.exit(0);
}
if (lstatSync(resolve(root, 'data')).isSymbolicLink() || lstatSync(resolve(root, 'data/development')).isSymbolicLink() || lstatSync(path).isSymbolicLink()) throw new Error('Development database must not be a symlink.');
const db = new Database(path, { fileMustExist: true });
db.pragma('foreign_keys = ON');
mkdirSync(resolve(root,'backups/development'), { recursive: true });
const backup = resolve(root, 'backups/development', `system-categories-${Date.now()}.db`);
await db.backup(backup);
const check = new Database(backup, { readonly: true });
if (check.pragma('integrity_check', { simple:true }) !== 'ok') throw new Error('Backup verification failed.');
check.close();
const preserved = ['tickets','ticket_events','ticket_comments','ticket_attachments','submission_receipts'];
const before = Object.fromEntries(preserved.map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()]));
db.transaction(() => {
  db.exec(SYSTEM_CATEGORY_SQL);
  const columns = db.pragma('table_info(tickets)').map(row => row.name);
  if (!columns.includes('system_category_id')) db.exec('ALTER TABLE tickets ADD COLUMN system_category_id TEXT REFERENCES system_categories(id)');
  if (!columns.includes('routing_queue')) db.exec("ALTER TABLE tickets ADD COLUMN routing_queue TEXT CHECK (routing_queue IN ('admin_triage','oebt_admin'))");
  db.exec('CREATE INDEX IF NOT EXISTS idx_tickets_system_category ON tickets(system_category_id,status); CREATE INDEX IF NOT EXISTS idx_tickets_assigned ON tickets(assigned_to,status)');
  for (const table of preserved) {
    const oldColumns = Object.keys(before[table][0] || {});
    if (!oldColumns.length) continue;
    const after = db.prepare(`SELECT ${oldColumns.join(',')} FROM ${table} ORDER BY 1`).all();
    if (JSON.stringify(before[table]) !== JSON.stringify(after)) throw new Error(`Preservation check failed: ${table}`);
  }
  if (db.pragma('foreign_key_check').length) throw new Error('Foreign key validation failed.');
})();
console.log(JSON.stringify({ environment:'isolated development', backup, preservation:'all original ticket, history, comment, attachment and receipt values unchanged', categories:db.prepare('SELECT id,name,primary_focal_id,default_queue FROM system_categories').all() }, null, 2));
db.close();
