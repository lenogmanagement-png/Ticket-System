import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import pg from 'pg';
if (process.env.NODE_ENV === 'production' || ['1','true'].includes(process.env.REPLIT_DEPLOYMENT)) throw new Error('Development only.');
if (process.argv.slice(2).some(arg => arg !== '--managed-postgres')) throw new Error('Unknown option.');
const sql = readFileSync(new URL('../schema/capa-v2-report-details.sql',import.meta.url),'utf8');
const root = resolve(new URL('..',import.meta.url).pathname);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const quote = name => `"${name.replaceAll('"','""')}"`;
const evidence = { productionAccessed:false, existingDataPreserved:false };
const db = new Database(resolve(root,'data/development/ticketing.db'),{fileMustExist:true});
try {
  db.transaction(() => {
    const names=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    const snapshot=()=>Object.fromEntries(names.map(({name})=>[name,hash(db.prepare(`SELECT * FROM ${quote(name)} ORDER BY rowid`).all())]));
    const before=snapshot(); db.exec(sql);
    if(JSON.stringify(before)!==JSON.stringify(snapshot())) throw new Error('Existing data changed; rolling back.');
    evidence.sqlite={preservedTables:before};
  })();
}finally{db.close();}
if(process.argv.includes('--managed-postgres')) {
  const env=process.env;
  if(!env.REPL_ID||!env.REPLIT_DEV_DOMAIN?.endsWith('.replit.dev')||env.REPLIT_HELIUM_ENABLED!=='true'||!env.DATABASE_URL||new URL(env.DATABASE_URL).hostname!=='helium'||env.LENOG_DATABASE_URL) throw new Error('Verified Editor managed Development target required.');
  const client=new pg.Client({connectionString:env.DATABASE_URL,connectionTimeoutMillis:10000});await client.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');await client.query("SET LOCAL lock_timeout='5s'");
    const names=(await client.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows;
    if(!['capa_v2_records','users','sessions','tickets'].every(name=>names.some(row=>row.tablename===name))) throw new Error('Existing CAPA V2 and Management tables required.');
    const snapshot=async()=>{
      const result={};for(const {tablename:name} of names) result[name]=hash((await client.query(`SELECT to_jsonb(t)::text AS value FROM public.${quote(name)} t ORDER BY to_jsonb(t)::text`)).rows);return result;
    };
    const before=await snapshot();await client.query(sql);
    if(JSON.stringify(before)!==JSON.stringify(await snapshot())) throw new Error('Existing data changed; rolling back.');
    await client.query('COMMIT');evidence.managedDevelopmentPostgres={preservedTables:before};
  }catch(error){await client.query('ROLLBACK');throw error;}finally{await client.end();}
}
evidence.existingDataPreserved=true;
const folder=resolve(root,'generated-artifacts/capa-official');mkdirSync(folder,{recursive:true});
writeFileSync(resolve(folder,'schema-preservation.json'),JSON.stringify(evidence,null,2));
console.log('Additive CAPA report tables applied in Development; all existing table contents unchanged. Production untouched.');
