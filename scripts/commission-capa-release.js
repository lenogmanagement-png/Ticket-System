import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { targetId } from '../src/launchTarget.js';
import { loadCommissioningPlan, commissionMissingProtections } from '../src/capa/oneTimeCommissioning.js';

export function commissioningBindings(env, plan) {
  if (env.NODE_ENV!=='production' || !['1','true'].includes(env.REPLIT_DEPLOYMENT)
      || env.REPL_ID!==plan.projectId || env.DATABASE_BACKEND!=='postgres') {
    throw new Error('One-time commissioning requires the existing published LENOG Production environment.');
  }
  if (Object.keys(env).some(k=>/^(?:TICKETING_DEV_|DEV_CAPA_|CAPA_DEV_)/.test(k) && env[k])) {
    throw new Error('Development configuration is forbidden in Production commissioning.');
  }
  const primary=env.LENOG_DATABASE_URL || env.DATABASE_URL;
  const runtime=env.CAPA_DATABASE_URL || primary;
  if (targetId(primary)!==targetId(runtime)) throw new Error('CAPA and Management must use the same Production database.');
  if (decodeURIComponent(new URL(primary).pathname.slice(1))!==plan.databaseName) throw new Error('Wrong Production database.');
  return {primary,runtime};
}

export async function runCommissioningRelease(args=process.argv.slice(2),env=process.env) {
  const {plan,hash}=loadCommissioningPlan();
  if (!args.includes('--inspect') && !args.includes('--execute-approved-plan')) {
    console.log(JSON.stringify({mode:'offline',connected:false,planHash:hash,approvalRequired:true})); return;
  }
  const value=name=>{const i=args.indexOf(name);return i<0?undefined:args[i+1];};
  const execute=args.includes('--execute-approved-plan');
  if (args.includes('--serve-after-verification') && !execute) throw new Error('Activation requires the separately approved commissioning release.');
  if (execute && value('--approved-plan-sha256')!==hash) throw new Error('Exact commissioning-plan execution approval required.');
  const {primary,runtime}=commissioningBindings(env,plan);
  let evidence;
  if (env.LENOG_CAPA_COMMISSION_RECOVERY_EVIDENCE_JSON) {
    try { evidence=JSON.parse(env.LENOG_CAPA_COMMISSION_RECOVERY_EVIDENCE_JSON); }
    catch { throw new Error('Recovery evidence must be valid non-secret JSON.'); }
  }
  const clients=[primary,runtime].map(connectionString=>new pg.Client({connectionString,
    connectionTimeoutMillis:10000,statement_timeout:30000,options:'-c search_path=pg_catalog,public -c synchronous_commit=on'}));
  let result;
  try {
    await clients[0].connect(); await clients[1].connect();
    result=await commissionMissingProtections({client:clients[0],runtimeClient:clients[1],
      connectionString:primary,projectId:env.REPL_ID,evidence,execute,approvedPlanHash:value('--approved-plan-sha256')});
    console.log(JSON.stringify({event:'CAPA_COMMISSIONING_RESULT',...result}));
  } finally { await Promise.allSettled(clients.map(client=>client.end())); }
  if (args.includes('--serve-after-verification')) {
    if (result.status!=='verified') throw new Error('CAPA activation requires committed runtime verification.');
    // Process-local only; no Production secret is created or rewritten.
    env.LENOG_CAPA_NATIVE_ENABLED='1';
    await import('../server.js');
  }
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  runCommissioningRelease().catch(async error=>{
    // Database errors are code-only to avoid leaking credentials or query values.
    console.error(JSON.stringify({event:'CAPA_COMMISSIONING_STOPPED',reason:error.code ||
      (error.message.includes('password') ? 'Verification failed' : error.message)}));
    if (process.argv.includes('--serve-after-verification')) {
      // A refused temporary commissioning operation preserves existing Ticketing.
      process.env.LENOG_CAPA_NATIVE_ENABLED='0';
      await import('../server.js');
    } else process.exitCode=1;
  });
}
