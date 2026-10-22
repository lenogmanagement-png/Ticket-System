import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { targetId } from '../src/launchTarget.js';
import { verifyCapaProtections } from '../src/capa/protectionReadiness.js';

const approvedHash = '53f929a0bc471714439e80b0cda365618eaa437f930302db93d7a023a40aa72f';
const initializerPath = new URL('../ops/capa-production-preparation/initialize-capa-console.sql', import.meta.url);
const tables = ['capa_counter','capa_records','capa_actions','capa_comments','capa_events','capa_receipts'];
const digest = value => createHash('sha256').update(value).digest('hex');
const adapter = client => ({ prepare(sql) { return { all: async (...values) => {
  let index=0; return (await client.query(sql.replaceAll('?', () => `$${++index}`),values)).rows;
} }; } });

// Read-only inspection, including whether a previous attempt actually committed.
export async function inspectCapaCommissioning(client, { runtimeRole, databaseName = 'neondb', numbering = 'counter', includeTicketCount = true }) {
  if (!runtimeRole) throw new Error('The published application database role must be explicitly identified.');
  const identity = (await client.query('SELECT current_database() AS database,current_user AS maintenance_role')).rows[0];
  if (identity.database !== databaseName) throw new Error('Selected database name does not match the confirmed Production target.');
  // Reuse the existing tested native structural contract as a READ-ONLY SELECT.
  // None of the old DO-block repair is executed.
  const reference = readFileSync(new URL('../ops/capa-production-preparation/repair-capa-initialization.sql',import.meta.url),'utf8');
  const query = reference.match(/SELECT jsonb_build_object\([\s\S]*?INTO actual;/)?.[0];
  const expected = reference.match(/\$native_contract\$([\s\S]*?)\$native_contract\$::jsonb/)?.[1];
  if (!query || !expected) throw new Error('Tested native schema contract unavailable.');
  const actual = (await client.query(query.replaceAll('ANY(names)','ANY($1::text[])').replace(' INTO actual;',';'),[tables])).rows[0].jsonb_build_object;
  if (digest(JSON.stringify(actual)) !== digest(JSON.stringify(JSON.parse(expected)))) throw new Error('Existing native CAPA schema differs; no changes authorized.');
  const counts = {};
  for (const table of tables.filter(name=>numbering!=='identity' || name!=='capa_counter')) counts[table] = Number((await client.query(`SELECT count(*) AS n FROM public.${table}`)).rows[0].n);
  const counter = numbering==='identity' ? [] : (await client.query('SELECT singleton,next_number FROM public.capa_counter')).rows;
  if (numbering !== 'identity' && (counter.length > 1 || (counter.length && (counter[0].singleton !== 1 || BigInt(counter[0].next_number) < 1n)))) throw new Error('Unexpected CAPA counter state.');
  const protection = await verifyCapaProtections(adapter(client), { allowMissing:true, counterRequired:numbering !== 'identity' });
  const native = readFileSync(new URL('../schema/capa-postgres.sql',import.meta.url),'utf8');
  const expectedFunctions = [...native.matchAll(/CREATE OR REPLACE FUNCTION public\.(capa_pg_\w+)\(\) RETURNS trigger LANGUAGE plpgsql AS \$\$([\s\S]*?)\$\$;/g)];
  const functions = (await client.query(`SELECT p.proname,p.pronargs,p.prosrc,p.prorettype::regtype::text AS returns,
    p.prosecdef,p.proisstrict,p.proretset,p.proleakproof,p.provolatile,p.proparallel,p.proconfig,l.lanname
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_language l ON l.oid=p.prolang
    WHERE n.nspname='public' AND p.proname LIKE 'capa\\_%' ESCAPE '\\'`)).rows;
  const normalize = value => value.trim().replace(/\s+/g,' ');
  for (const fn of functions) {
    const found=expectedFunctions.find(match => match[1]===fn.proname);
    if (!found || fn.pronargs || fn.returns!=='trigger' || fn.prosecdef || fn.proisstrict || fn.proretset || fn.proleakproof
        || fn.provolatile!=='v' || fn.proparallel!=='u' || fn.proconfig || fn.lanname!=='plpgsql'
        || normalize(fn.prosrc)!==normalize(found[2])) throw new Error('Conflicting native CAPA protection function; no replacement authorized.');
  }
  const permissions=[];
  for (const name of [...tables.filter(name=>numbering !== 'identity' || name !== 'capa_counter'),'users']) {
    const rights=name==='users'?['SELECT']:name==='capa_counter'?['SELECT','UPDATE']:
      ['capa_records','capa_actions'].includes(name)?['SELECT','INSERT','UPDATE']:['SELECT','INSERT'];
    for (const right of rights) permissions.push({object:`public.${name}`,right,
      allowed:(await client.query('SELECT has_table_privilege($1,$2,$3) AS allowed',[runtimeRole,`public.${name}`,right])).rows[0].allowed});
  }
  for (const name of ['records','actions','comments','events']) permissions.push({object:`public.capa_${name}_id_seq`,right:'USAGE',
    allowed:(await client.query("SELECT has_sequence_privilege($1,$2,'USAGE') AS allowed",[runtimeRole,`public.capa_${name}_id_seq`])).rows[0].allowed});
  permissions.push({object:'public',right:'USAGE',allowed:(await client.query("SELECT has_schema_privilege($1,'public','USAGE') AS allowed",[runtimeRole])).rows[0].allowed});
  const missingFunctions=expectedFunctions.map(match=>match[1]).filter(name=>!functions.some(fn=>fn.proname===name));
  const businessEmpty=tables.filter(name=>name!=='capa_counter').every(name=>counts[name]===0);
  const ready=(numbering === 'identity' || counter.length===1) && protection.missing.length===0 && missingFunctions.length===0 && permissions.every(p=>p.allowed);
  // The approved file creates all protections. Never replay it on partial commits.
  const exactInitializerApplicable=numbering !== 'identity' && businessEmpty && !counter.length && !functions.length && protection.installed===0;
  if (exactInitializerApplicable) {
    for (const name of ['records','actions','comments','events']) {
      const state=(await client.query(`SELECT last_value,is_called FROM public.capa_${name}_id_seq`)).rows[0];
      if (state.is_called || BigInt(state.last_value)!==1n) throw new Error('Previously used CAPA sequence; do not initialize or reset numbering.');
    }
  }
  return { ...identity,runtimeRole,counts,counter,protection,missingFunctions,permissions,ready,exactInitializerApplicable,
    ...(includeTicketCount ? {tickets:Number((await client.query('SELECT count(*) AS n FROM public.tickets')).rows[0].n)} : {}) };
}

export async function readOnlyInspection(client, options) {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try { const result=await inspectCapaCommissioning(client,options);await client.query('COMMIT');return result; }
  catch(error) { await client.query('ROLLBACK');throw error; }
}

// Explicit one-time maintenance operation; never imported by application startup.
// The ONLY write payload is the exact hash-pinned, already approved initializer.
export async function executeApprovedInitializer(client, options) {
  const bytes=readFileSync(initializerPath);
  if (options.approvedSha256!==approvedHash || digest(bytes)!==approvedHash) throw new Error('Exact initializer approval/hash mismatch.');
  const before=await readOnlyInspection(client,options);
  if (before.ready) return {executed:false,reason:'Already initialized; no SQL replayed',before};
  if (!before.exactInitializerApplicable) throw new Error('A partial initialization exists. The approved full initializer cannot be replayed; a different repair requires separate approval.');
  if (before.permissions.some(p=>!p.allowed)) throw new Error('Published runtime privileges are incomplete; no grants or installation performed.');
  if (options.confirmedTargetId!==targetId(options.connectionString) || options.confirmedPitrDays!==7) throw new Error('Current platform Production mapping and seven-day PITR must be confirmed before execution.');
  try { await client.query(bytes.toString('utf8')); }
  catch(error) { await client.query('ROLLBACK').catch(()=>{});throw error; }
  const after=await readOnlyInspection(client,options);
  if (!after.ready) throw new Error('Initializer committed but verification failed. Do not retry or publish; inspect the retained schema.');
  return {executed:true,sha256:approvedHash,before,after};
}

async function main() {
  const args=process.argv.slice(2);
  const value=name=>{const i=args.indexOf(name);return i<0?undefined:args[i+1];};
  if (!args.includes('--inspect') && !args.includes('--execute-approved-initializer')) {
    console.log(JSON.stringify({mode:'offline',connected:false,approvedFile:initializerPath.pathname,sha256:approvedHash}));return;
  }
  const connectionString=process.env.CAPA_PRODUCTION_DATABASE_URL;
  if (!connectionString) throw new Error('Provide the independently verified Production maintenance binding as CAPA_PRODUCTION_DATABASE_URL; Editor DATABASE_URL is never used.');
  const options={connectionString,runtimeRole:process.env.CAPA_PRODUCTION_RUNTIME_ROLE,
    approvedSha256:value('--approved-sha256'),confirmedTargetId:value('--confirmed-target-id'),confirmedPitrDays:Number(value('--confirmed-pitr-days'))};
  const client=new pg.Client({connectionString,connectionTimeoutMillis:10000,statement_timeout:30000,options:'-c search_path=pg_catalog,public'});
  await client.connect();
  try {
    const result=args.includes('--execute-approved-initializer') ? await executeApprovedInitializer(client,options) : await readOnlyInspection(client,options);
    console.log(JSON.stringify({targetId:targetId(connectionString),...result}));
  } finally {await client.end();}
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  main().catch(error=>{console.error('CAPA commissioning stopped:',error.code||error.message);process.exitCode=1;});
}
