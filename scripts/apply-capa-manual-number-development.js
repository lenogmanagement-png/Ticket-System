// Fixed local Development target only. Never reads DATABASE_URL or production data.
import Database from 'better-sqlite3';
import { readFileSync, mkdirSync, lstatSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { numberKey, numericSeries, nextNumber } from '../src/capa-v2/numbering.js';
import { publishedRuntime } from '../src/ssoDeployment.js';
const root=fileURLToPath(new URL('../',import.meta.url));
if(publishedRuntime(process.env)||process.env.NODE_ENV==='production')throw new Error('Development only. Production runtime refused.');
if(process.argv.slice(2).some(arg=>arg!=='--execute'))throw new Error('Only --execute is supported.');
const target=resolve(root,'data/development/ticketing.db');
if(lstatSync(target).isSymbolicLink()||lstatSync(resolve(root,'data/development')).isSymbolicLink())throw new Error('Development storage must not be a symlink.');
const db=new Database(target,{fileMustExist:true});
try{
 const records=db.prepare('SELECT id,capa_no FROM capa_v2_records ORDER BY id').all(),keys=new Map(),conflicts=[];
 for(const record of records){const key=numberKey(record.capa_no);if(!key)continue;if(keys.has(key))conflicts.push([keys.get(key),record]);else keys.set(key,record);}
 console.log(JSON.stringify({scope:'local Development SQLite only',records:records.length,occupiedNumbers:[...keys.keys()],officialNumeric001:records.filter(record=>numericSeries(record.capa_no)&&Number(record.capa_no)===1),nextOfficialNumber:await nextNumber(db),aliasConflicts:conflicts}));
 if(conflicts.length)throw new Error('Existing number aliases conflict. No schema or records changed. Review before proceeding.');
 if(process.argv.includes('--execute')){
  const folder=resolve(root,'backups/development');mkdirSync(folder,{recursive:true});
  const backup=resolve(folder,`capa-manual-number-${Date.now()}.db`);await db.backup(backup);
  const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  const snapshot=()=>createHash('sha256').update(JSON.stringify(tables.map(({name})=>[name,db.prepare(`SELECT * FROM "${name.replaceAll('"','""')}" ORDER BY rowid`).all()]))).digest('hex');
  let before,after;
  db.transaction(()=>{before=snapshot();db.exec(readFileSync(new URL('../schema/capa-v2-manual-number-development.sql',import.meta.url),'utf8'));after=snapshot();if(before!==after)throw new Error('Business rows changed: rolling back.');})();
  console.log(JSON.stringify({applied:true,backup,businessRowsUnchanged:before===after,businessRowsSha256:after}));
 }
}finally{db.close();}
