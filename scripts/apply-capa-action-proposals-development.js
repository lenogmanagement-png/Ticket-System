import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import pg from 'pg';
import { proposalColumns } from '../src/capa-v2/actionProposals.js';

if(process.env.NODE_ENV==='production'||['1','true'].includes(process.env.REPLIT_DEPLOYMENT))throw new Error('Development only.');
const args=process.argv.slice(2);if(args.some(arg=>arg!=='--managed-postgres'))throw new Error('Unknown option.');
const root=resolve(new URL('..',import.meta.url).pathname),quote=name=>`"${name.replaceAll('"','""')}"`;
const hash=rows=>createHash('sha256').update(JSON.stringify(rows)).digest('hex');
const evidence={productionAccessed:false,existingDataPreserved:false};
const db=new Database(resolve(root,'data/development/ticketing.db'),{fileMustExist:true});
try{
  db.transaction(()=>{
    const names=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row=>row.name);
    const columns=Object.fromEntries(names.map(name=>[name,db.prepare(`PRAGMA table_info(${quote(name)})`).all().map(row=>row.name)]));
    const snapshot=()=>Object.fromEntries(names.map(name=>[name,hash(db.prepare(`SELECT ${columns[name].map(quote).join(',')} FROM ${quote(name)} ORDER BY rowid`).all())]));
    const before=snapshot();
    for(const[name,definition]of Object.entries(proposalColumns))if(!columns.capa_v2_actions.includes(name))db.exec(`ALTER TABLE capa_v2_actions ADD COLUMN ${name} ${definition}`);
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_capa_v2_proposal_key ON capa_v2_actions(capa_id,proposal_key) WHERE proposal_key <> ''");
    if(JSON.stringify(before)!==JSON.stringify(snapshot()))throw new Error('Existing data changed; rolling back.');
    evidence.sqlite={preservedTables:before};
  })();
}finally{db.close();}
if(args.includes('--managed-postgres')){
  const env=process.env;
  if(!env.REPL_ID||!env.REPLIT_DEV_DOMAIN?.endsWith('.replit.dev')||env.REPLIT_HELIUM_ENABLED!=='true'||!env.DATABASE_URL||new URL(env.DATABASE_URL).hostname!=='helium'||env.LENOG_DATABASE_URL)throw new Error('Verified Editor managed Development target required.');
  const client=new pg.Client({connectionString:env.DATABASE_URL,connectionTimeoutMillis:10000});await client.connect();
  try{
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');await client.query("SET LOCAL lock_timeout='5s'");
    const names=(await client.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows.map(row=>row.tablename);
    if(!['capa_v2_actions','capa_v2_records','tickets','users','sessions'].every(name=>names.includes(name)))throw new Error('Existing CAPA and Management tables required.');
    const columns={};for(const name of names)columns[name]=(await client.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position",[name])).rows.map(row=>row.column_name);
    const snapshot=async()=>{
      const result={};for(const name of names)result[name]=hash((await client.query(`SELECT row_to_json(t)::text AS value FROM (SELECT ${columns[name].map(quote).join(',')} FROM public.${quote(name)}) t ORDER BY row_to_json(t)::text`)).rows);return result;
    };
    const before=await snapshot();await client.query(readFileSync(new URL('../schema/capa-v2-action-proposals.sql',import.meta.url),'utf8'));
    if(JSON.stringify(before)!==JSON.stringify(await snapshot()))throw new Error('Existing data changed; rolling back.');
    await client.query('COMMIT');evidence.managedDevelopmentPostgres={preservedTables:before};
  }catch(error){await client.query('ROLLBACK');throw error;}finally{await client.end();}
}
evidence.existingDataPreserved=true;const folder=resolve(root,'generated-artifacts/capa-action-proposals');mkdirSync(folder,{recursive:true});
writeFileSync(resolve(folder,'migration-preservation.json'),JSON.stringify(evidence,null,2)+'\n');
console.log('Additive CAPA proposal columns installed in Development; all existing column values and records preserved. Production untouched.');
