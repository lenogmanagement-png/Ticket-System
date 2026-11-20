// Instrumentation exists only in copied, temporary apps; no diagnostics endpoint
// or query logging is installed in the shipped application.
import assert from 'node:assert/strict';
import { mkdtempSync, cpSync, symlinkSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import pg from 'pg';
import { freePort } from './mockLenog.js';
import { isolatedTestEnvironment } from './isolatedEnvironment.js';
import { sessionFixture } from './fixtureSession.js';

export const postgresAvailable = spawnSync('initdb', ['--version']).status === 0;
export async function performanceApp(t, { schemaSql } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ticket-performance-')), data = join(root, 'postgres');
  const env = isolatedTestEnvironment(), port = await freePort(), appPort = await freePort();
  let server, pool, running = false;
  const run = (cmd, args) => { const r = spawnSync(cmd, args, { env, encoding: 'utf8', timeout: 30000 }); assert.equal(r.status, 0, r.stderr); };
  t.after(async () => {
    if (server?.exitCode === null) { const ended = once(server, 'exit'); server.kill(); await ended; }
    await pool?.end();
    if (running) run('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']);
    rmSync(root, { recursive: true, force: true });
  });
  run('initdb', ['-D', data, '--auth=trust', '-U', 'performance_fixture', '--no-locale']);
  run('pg_ctl', ['-D', data, '-l', join(root, 'postgres.log'), '-o', `-p ${port} -h 127.0.0.1 -k ${root}`, '-w', 'start']); running = true;
  const url = `postgresql://performance_fixture@127.0.0.1:${port}/postgres`;
  pool = new pg.Pool({ connectionString: url });
  await pool.query(schemaSql ?? readFileSync(new URL('../schema/postgres.sql', import.meta.url), 'utf8'));
  await pool.query("INSERT INTO users(id,name,email,password_hash,role) VALUES(1,'Performance Admin','admin@performance.invalid','unused','admin'),(2,'Requester','owner@performance.invalid','unused','user')");
  await pool.query(`INSERT INTO tickets(title,description,status,created_by,category,department,priority)
    SELECT 'Historical fixture '||n, repeat('Saved description. ',30), CASE WHEN n%3=0 THEN 'Done' WHEN n%3=1 THEN 'New' ELSE 'In Progress' END, 2,'System Failure','HR','Medium' FROM generate_series(1,1000) n`);
  await pool.query("INSERT INTO ticket_events(ticket_id,action,to_status,actor_id) SELECT id,'create',status,2 FROM tickets");
  const secret = 'isolated-ticket-performance-secret', session = sessionFixture(1, secret);
  await pool.query('INSERT INTO sessions(sid,expires,data) VALUES($1,$2,$3)', [session.sid, session.expires, session.data]);
  for (const file of ['src', 'public', 'server.js', 'package.json']) cpSync(new URL(`../${file}`, import.meta.url), join(root, file), { recursive: true });
  if (process.env.TICKETING_PERFORMANCE_BASELINE === '1') {
    for (const file of ['public/js/app.js', 'public/index.html', 'src/routes/tickets.js', 'src/ticketResolution.js']) writeFileSync(join(root, file), execFileSync('git', ['show', (process.env.TICKETING_PERFORMANCE_BASELINE_REF || 'HEAD')+':'+file]));
  }
  symlinkSync(new URL('../node_modules', import.meta.url).pathname, join(root, 'node_modules'), 'dir');
  writeFileSync(join(root, 'performanceProbe.js'), `
import pg from 'pg';
import { AsyncLocalStorage } from 'node:async_hooks';
const scope=new AsyncLocalStorage();let sequence=0;
globalThis.ticketPerformanceStage=(name,ms)=>{const trace=scope.getStore();if(trace)(trace.stages||={})[name]=ms;};
const original=pg.Client.prototype.query;
pg.Client.prototype.query=function(...args){
 const trace=scope.getStore(),start=performance.now(),sql=typeof args[0]==='string'?args[0]:args[0]?.text;
 const finish=()=>{if(trace)trace.queries.push({sql:sql?.replace(/\\s+/g,' ').trim(),ms:performance.now()-start,at:performance.now()-trace.start});};
 if(typeof args.at(-1)==='function'){const cb=args.pop();args.push(function(...values){finish();return cb.apply(this,values);});return original.apply(this,args);}
 const result=original.apply(this,args);return result?.finally?result.finally(finish):result;
};
const connect=pg.Pool.prototype.connect;
pg.Pool.prototype.connect=function(...args){const trace=scope.getStore(),start=performance.now();
 const finish=()=>{if(trace)trace.poolWaitMs+=performance.now()-start;};
 if(typeof args[0]==='function'){const cb=args[0];return connect.call(this,function(...values){finish();return cb.apply(this,values);});}
 return connect.apply(this,args).finally(finish);
};
export function performanceProbe(req,res,next){const trace={id:String(++sequence),path:req.originalUrl,method:req.method,start:performance.now(),queries:[],poolWaitMs:0};res.set('X-Performance-Id',trace.id);
 res.on('finish',()=>console.log('PERF_TRACE '+JSON.stringify({...trace,start:undefined,status:res.statusCode,ms:performance.now()-trace.start})));
 scope.run(trace,next);
}
`);
  const ticketRoute = join(root, 'src/routes/tickets.js');
  writeFileSync(ticketRoute, readFileSync(ticketRoute, 'utf8').replace('const verdict = canTransition(action, ticket, req.user);',
    "const validationStarted = performance.now(); const verdict = canTransition(action, ticket, req.user); globalThis.ticketPerformanceStage('permissions', performance.now()-validationStarted);"));
  let source = readFileSync(join(root, 'server.js'), 'utf8');
  source = "import { performanceProbe } from './performanceProbe.js';\n" + source.replace('const app = express();', 'const app = express();\napp.use(performanceProbe);');
  writeFileSync(join(root, 'server.js'), source);
  const traces = new Map(), waiting = new Map(); let buffer = '', errors = '';
  server = spawn(process.execPath, [join(root, 'server.js')], { cwd: root, env: { ...env, NODE_ENV: 'development', DATABASE_BACKEND: 'postgres', DATABASE_URL: url, SESSION_SECRET: secret, PORT: String(appPort) }, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stderr.on('data', bytes => errors += bytes);
  server.stdout.on('data', bytes => { buffer += bytes; const lines = buffer.split('\n'); buffer = lines.pop(); for (const line of lines) if (line.startsWith('PERF_TRACE ')) { const trace = JSON.parse(line.slice(11)); traces.set(trace.id, trace); waiting.get(trace.id)?.(trace); } });
  await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error(errors || 'Performance app startup timed out')), 15000); server.stdout.once('data', () => { clearTimeout(timer); resolve(); }); server.once('exit', code => { clearTimeout(timer); reject(new Error(`Performance app ${code}: ${errors}`)); }); });
  return { pool, root, traces, traceFor: id => traces.has(id) ? Promise.resolve(traces.get(id)) : new Promise((resolve, reject) => { const timeout = setTimeout(() => reject(new Error('Trace unavailable: '+id)), 2000); waiting.set(id, trace => { clearTimeout(timeout); waiting.delete(id); resolve(trace); }); }), cookie: session.cookie, origin: `http://127.0.0.1:${appPort}` };
}
