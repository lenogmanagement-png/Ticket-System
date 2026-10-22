import Database from 'better-sqlite3';
import { resolve } from 'node:path';
import { seedCapaV2TestData } from '../src/capa-v2/testData.js';
import { capaV2Store } from '../src/capa-v2/store.js';
if (process.env.NODE_ENV === 'production' || ['1','true'].includes(process.env.REPLIT_DEPLOYMENT)) throw new Error('Development only. Use the separately approved authenticated CAPA operation for Production.');
const root = resolve(new URL('..',import.meta.url).pathname);
const sqlite = new Database(resolve(root,'data/development/ticketing.db'),{fileMustExist:true});
sqlite.pragma('foreign_keys = ON');
try {
  const actor = sqlite.prepare("SELECT id FROM users WHERE role='admin' AND status='active' AND deleted_at IS NULL ORDER BY id LIMIT 1").get();
  if (!actor) throw new Error('Existing Development System Administrator required.');
  const database = {kind:'sqlite',prepare:sql=>sqlite.prepare(sql),transaction:callback=>async()=>{
    sqlite.exec('BEGIN IMMEDIATE');try{const result=await callback();sqlite.exec('COMMIT');return result;}catch(error){sqlite.exec('ROLLBACK');throw error;}
  }};
  console.log(JSON.stringify(await seedCapaV2TestData(capaV2Store(database),actor.id)));
} finally { sqlite.close(); }
