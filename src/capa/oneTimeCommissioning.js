// Explicit maintenance CLI only. Never imported by server.js or HTTP routes.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { inspectCapaCommissioning, readOnlyInspection } from '../../scripts/commission-capa-production.js';
import { targetId } from '../launchTarget.js';

const root = new URL('../../', import.meta.url);
const planPath = new URL('ops/capa-production-preparation/ONE_TIME_PLAN.json', root);
const sqlPath = 'ops/capa-production-preparation/commission-protections-only.sql';
const markerOperation = 'lenog-capa-protections-v1';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const markerQuery = "SELECT obj_description('public.capa_records'::regclass,'pg_class') AS marker";

export function loadCommissioningPlan() {
  const bytes = readFileSync(planPath), plan = JSON.parse(bytes);
  for (const [path, hash] of Object.entries(plan.files)) {
    if (digest(readFileSync(new URL(path, root))) !== hash) throw new Error('Commissioning package hash mismatch; execution refused.');
  }
  return { plan, hash:digest(bytes) };
}

export function verifyRecoveryEvidence(evidence, { projectId, connectionString, now = Date.now() }) {
  // Managed PITR cannot be established with PostgreSQL SQL. Require current,
  // explicit platform evidence, never infer it from WAL settings or old reports.
  const observed = Date.parse(evidence?.observedAt);
  if (evidence?.source !== 'Replit Production recovery settings'
      || evidence.projectId !== projectId || evidence.targetId !== targetId(connectionString)
      || evidence.recoveryAvailable !== true || !Number.isInteger(evidence.retentionDays)
      || evidence.retentionDays < 7 || !Number.isFinite(observed)
      || observed > now || now-observed > 24*60*60*1000
      || typeof evidence.evidenceReference !== 'string' || !/^[A-Za-z0-9_.:/ -]{1,200}$/.test(evidence.evidenceReference)) {
    throw new Error('Current platform evidence for this Production target and at least seven-day recovery is required; no writes performed.');
  }
  return { source:evidence.source, observedAt:evidence.observedAt, retentionDays:evidence.retentionDays,
    evidenceReference:evidence.evidenceReference };
}

function protectionStatements() {
  const sql = readFileSync(new URL(sqlPath, root),'utf8');
  const functions = [...sql.matchAll(/^CREATE FUNCTION public\.(capa_pg_\w+)\(\) RETURNS trigger LANGUAGE plpgsql AS '((?:[^']|'')*)';/gm)]
    .map(m=>({name:m[1],sql:m[0]}));
  const triggers = [...sql.matchAll(/^CREATE TRIGGER (\w+) [^\n]+ ON public\.(capa_\w+) [^\n]+;/gm)]
    .map(m=>({name:`${m[2]}.${m[1]}`,sql:m[0]}));
  if (functions.length!==2 || triggers.length!==14) throw new Error('Protection-only payload is incomplete.');
  return {functions,triggers};
}

async function marker(client) {
  const raw = (await client.query(markerQuery)).rows[0].marker;
  if (!raw) return null;
  let value; try { value=JSON.parse(raw); } catch { throw new Error('Existing CAPA table comment must be preserved; no overwrite authorized.'); }
  if (value.operation!==markerOperation) throw new Error('Existing CAPA table comment must be preserved; no overwrite authorized.');
  return value;
}

async function writeMarker(client, value) {
  // COMMENT cannot bind a parameter directly. PostgreSQL quotes the JSON literal;
  // none of the marker fields include connection strings or business contents.
  const statement=(await client.query("SELECT format('COMMENT ON TABLE public.capa_records IS %L', $1::text) AS sql",[JSON.stringify(value)])).rows[0].sql;
  await client.query(statement);
}

async function verifyIdentity(client) {
  const r=(await client.query(`SELECT a.attidentity,
    pg_get_serial_sequence('public.capa_records','id') AS sequence
    FROM pg_attribute a WHERE a.attrelid='public.capa_records'::regclass
      AND a.attname='id' AND NOT a.attisdropped`)).rows[0];
  if (r?.attidentity!=='d' || !r.sequence) throw new Error('Existing CAPA record identity required; no schema change authorized.');
}

// Both clients are supplied by the maintenance CLI from existing Production
// bindings. The runtime client's actual current_user is used, never guessed PGUSER.
export async function commissionMissingProtections({ client, runtimeClient, connectionString,
  projectId, evidence, approvedPlanHash, execute = false, databaseName = 'neondb' }) {
  const {plan,hash} = loadCommissioningPlan();
  if (projectId!==plan.projectId) throw new Error('Wrong LENOG project; execution refused.');
  if (execute && approvedPlanHash!==hash) throw new Error('Separate approval of this exact one-time plan is required.');
  const runtimeIdentity=(await runtimeClient.query('SELECT current_database() AS database,current_user AS role')).rows[0];
  if (runtimeIdentity.database!==databaseName) throw new Error('Runtime binding database mismatch.');
  const options={runtimeRole:runtimeIdentity.role,databaseName,numbering:'identity'};
  const runtimeOptions={...options,includeTicketCount:false};
  const before=await readOnlyInspection(client,options);
  await verifyIdentity(client);
  const prior=await marker(client);
  if (prior && (prior.planHash!==hash || prior.targetId!==targetId(connectionString))) throw new Error('A different commissioning marker exists; separate review required.');
  if (prior && prior.outcome!=='committed') throw new Error('A previous attempt is reserved or uncertain. No automatic retry; preserve its marker for review.');
  // Verify through the runtime connection, not merely simulated role membership.
  const runtimeBefore=await readOnlyInspection(runtimeClient,runtimeOptions);
  const recovery=execute ? verifyRecoveryEvidence(evidence,{projectId,connectionString}) : undefined;
  if (prior || before.ready) {
    if (!before.ready || !runtimeBefore.ready) throw new Error('Committed commissioning state has drifted; no automatic repair permitted.');
    return {status:'verified',executed:false,planHash:hash,before,after:runtimeBefore,marker:prior,recovery};
  }
  if (!execute) return {status:'inspection',executed:false,planHash:hash,before,runtime:runtimeBefore};
  if (before.permissions.some(p=>!p.allowed)) throw new Error('Runtime CAPA permissions missing; no grants authorized.');
  const owner=(await client.query("SELECT pg_has_role(current_user,relowner,'USAGE') AS allowed FROM pg_class WHERE oid='public.capa_records'::regclass")).rows[0];
  if (!owner.allowed) throw new Error('Primary binding cannot write the one-time CAPA metadata marker; no permission changes authorized.');
  if (before.missingFunctions.length && !(await client.query("SELECT has_schema_privilege(current_user,'public','CREATE') AS allowed")).rows[0].allowed) {
    throw new Error('Primary binding cannot create the missing CAPA protection functions; no grants authorized.');
  }
  for (const name of new Set(before.protection.missing.map(name=>name.split('.')[0]))) {
    if (!(await client.query("SELECT has_table_privilege(current_user,$1,'TRIGGER') AS allowed",[`public.${name}`])).rows[0].allowed) {
      throw new Error('Primary binding cannot install missing CAPA triggers; no grants authorized.');
    }
  }
  const lock=(await client.query("SELECT pg_try_advisory_lock(hashtextextended('lenog-capa-one-time-commissioning',0)) AS acquired")).rows[0].acquired;
  if (!lock) throw new Error('Another commissioning operation owns the lock; no retry performed.');
  let inTransaction=false;
  try {
    // The durable reservation commits BEFORE any protection SQL. Any crash,
    // rollback or uncertain result leaves a marker preventing accidental replay.
    await client.query('BEGIN'); inTransaction=true;
    if (await marker(client)) throw new Error('Commissioning already claimed; no retry performed.');
    const reservation={operation:markerOperation,planHash:hash,targetId:targetId(connectionString),
      outcome:'reserved',runtimeRole:runtimeIdentity.role,startedAt:new Date().toISOString(),recovery};
    await writeMarker(client,reservation);
    await client.query('COMMIT'); inTransaction=false;

    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ'); inTransaction=true;
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query(`LOCK TABLE public.capa_counter,public.capa_records,public.capa_actions,
      public.capa_comments,public.capa_events,public.capa_receipts IN SHARE ROW EXCLUSIVE MODE`);
    const lockedBefore=await inspectCapaCommissioning(client,options);
    const statements=protectionStatements();
    const applied=[];
    for (const fn of statements.functions) if (lockedBefore.missingFunctions.includes(fn.name)) {
      await client.query(fn.sql); applied.push(fn.name);
    }
    // Counter protection triggers are unnecessary for identity numbering and are
    // deliberately not touched. Install only the twelve required business guards.
    for (const trigger of statements.triggers) if (lockedBefore.protection.missing.includes(trigger.name)) {
      await client.query(trigger.sql); applied.push(trigger.name);
    }
    const after=await inspectCapaCommissioning(client,options);
    if (!after.ready || JSON.stringify(after.counts)!==JSON.stringify(lockedBefore.counts)) {
      throw new Error('Protection verification failed or CAPA counts changed; transaction refused.');
    }
    const outcome={...reservation,outcome:'committed',completedAt:new Date().toISOString(),
      applied,counts:after.counts,ticketsObserved:after.tickets};
    await writeMarker(client,outcome);
    await client.query('COMMIT'); inTransaction=false;
    const committed=await readOnlyInspection(runtimeClient,runtimeOptions);
    if (!committed.ready) throw new Error('Committed state failed actual runtime verification; do not publish or retry writes.');
    return {status:'verified',executed:true,planHash:hash,before,after:committed,marker:outcome};
  } catch (error) {
    if (inTransaction) await client.query('ROLLBACK').catch(()=>{});
    // Retain reservation if protection transaction failed. Owner-only platform
    // logs record the failure; no successful outcome is falsely recorded.
    throw error;
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtextextended('lenog-capa-one-time-commissioning',0))").catch(()=>{});
  }
}
