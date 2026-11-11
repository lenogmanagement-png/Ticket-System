import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { performanceApp, postgresAvailable } from './ticketPerformanceFixture.js';
const executablePath = process.env.TEST_CHROMIUM_PATH || spawnSync('which', ['chromium'], { encoding: 'utf8' }).stdout.trim();
const stats = values => { const v = [...values].sort((a,b) => a-b); return { samples:v.length, medianMs:v[Math.floor(v.length/2)], p95Ms:v[Math.ceil(v.length*.95)-1], slowestMs:v.at(-1) }; };

test('repeatable isolated PostgreSQL lifecycle, query/stage and browser completion benchmark', { skip: !postgresAvailable || !executablePath, timeout: 180000 }, async t => {
  const app = await performanceApp(t), result = { environment:'isolated local PostgreSQL 16, 1000 historical tickets, real Chromium, no injected latency; not Production', operations:{}, browser:[] };
  const request = async (path, body) => {
    const start=performance.now(), response=await fetch(app.origin+'/api'+path,{method:body?'POST':'GET',headers:{Cookie:app.cookie,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
    const data=await response.json(), ms=performance.now()-start;
    const trace=await app.traceFor(response.headers.get('x-performance-id'));
    assert.equal(response.status,200,JSON.stringify(data));assert.ok(trace,'finished request trace');
    return { data, ms, trace };
  };
  const samples={};
  const record = (key, measured) => (samples[key] ||= []).push(measured);
  for(let n=0;n<20;n++) {
    const {rows:[ticket]}=await app.pool.query("INSERT INTO tickets(title,description,created_by,category,department,priority) VALUES($1,'Isolated lifecycle benchmark',2,'System Failure','HR','High') RETURNING id",['Benchmark '+n]);
    for(const action of ['acknowledge','start','complete','close']) {
      const measured=await request(`/tickets/${ticket.id}/${action}`, {note:action==='complete'?`Saved resolution ${n}`:'Lifecycle benchmark'});
      record(action,measured);
      if(action==='acknowledge')assert.equal(measured.data.ticket.assigned_to,1);
      if(action==='complete'){assert.equal(measured.data.ticket.resolution_note,`Saved resolution ${n}`);assert.equal(measured.data.ticket.completed_by,1);}
    }
    // Remarks edits use the supported reopen/start-of-work + recomplete lifecycle;
    // there is no separate assignment or resolution-edit endpoint to benchmark.
    await request(`/tickets/${ticket.id}/reopen`,{note:'Recheck resolution'});
    record('recomplete_with_updated_remarks',await request(`/tickets/${ticket.id}/complete`,{note:`Updated resolution ${n}`}));
    const persisted=await request(`/tickets/${ticket.id}`);
    assert.equal(persisted.data.ticket.status,'Done');assert.equal(persisted.data.ticket.resolution_note,`Updated resolution ${n}`);
    const events=(await request(`/tickets/${ticket.id}/history`)).data.events;
    assert.equal(events.filter(e=>e.action==='complete').length,2);
    for(const [key,path] of [['request_register_and_dashboard','/dashboard?register_q=Benchmark'],['all_tickets','/tickets?monitor=1&sort=urgency'],['weekly_completions','/dashboard/weekly-completions'],['urgent_tickets','/dashboard/urgent-tickets'],['performance_trend','/dashboard/performance-trend']]) record(key,await request(path));
  }
  for(const [key,rows]of Object.entries(samples)) {
    const traces=rows.map(r=>r.trace);
    result.operations[key]={...stats(rows.map(r=>r.ms)),server:stats(traces.map(r=>r.ms)),queryCount:stats(traces.map(r=>r.queries.length)),queryTime:stats(traces.map(r=>r.queries.reduce((sum,q)=>sum+q.ms,0))),poolWait:stats(traces.map(r=>r.poolWaitMs)),slowestTrace:rows.reduce((a,b)=>a.ms>b.ms?a:b).trace};
  }
  const complete=samples.complete.map(r=>r.trace);
  assert.ok(complete.every(trace=>Number.isFinite(trace.stages?.permissions)));
  const sum=(trace,regex)=>trace.queries.filter(q=>regex.test(q.sql)).reduce((n,q)=>n+q.ms,0);
  result.completionStages={permissionValidation:stats(complete.map(t=>t.stages.permissions)),transaction:stats(complete.map(t=>{const begin=t.queries.find(q=>q.sql==='BEGIN');return t.queries.find(q=>q.sql==='COMMIT').at-begin.at+begin.ms;})),authenticationQueries:stats(complete.map(t=>sum(t,/^SELECT (data, expires FROM sessions|id, name, email, role)/))),ticketLock:stats(complete.map(t=>sum(t,/FOR UPDATE/))),ticketUpdates:stats(complete.map(t=>sum(t,/^UPDATE tickets /))),activityInsert:stats(complete.map(t=>sum(t,/^INSERT INTO ticket_events /))),businessCommit:stats(complete.map(t=>t.queries.find(q=>q.sql==='COMMIT').ms)),commitReachedAt:stats(complete.map(t=>t.queries.find(q=>q.sql==='COMMIT').at)),afterCommitToResponse:stats(complete.map(t=>t.ms-t.queries.find(q=>q.sql==='COMMIT').at))};
  result.queryPlans={};
  for(const [key,sql]of [['ticket_lock','SELECT * FROM tickets WHERE id=1001 FOR UPDATE'],['ticket_detail',result.operations.complete.slowestTrace.queries.find(q=>q.sql.startsWith('SELECT t.*,')).sql]]) {
    result.queryPlans[key]=(await app.pool.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) '+sql,sql.includes('$1')?[1001]:[])).rows[0]['QUERY PLAN'];
  }
  const browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:1440,height:1000}});await context.addCookies([{name:'connect.sid',value:app.cookie.slice('connect.sid='.length),url:app.origin}]);
  const page=await context.newPage(), errors=[];page.on('pageerror',e=>errors.push(e.message));
  for(let n=0;n<8;n++) {
    const {rows:[ticket]}=await app.pool.query("INSERT INTO tickets(title,description,status,created_by,category,department,priority) VALUES($1,'Browser benchmark','In Progress',2,'System Failure','HR','High') RETURNING id",['Browser completion '+n]);
    await page.goto(app.origin+'/?view=tickets');
    const searched=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/tickets'&&new URL(r.url()).searchParams.get('q')==='Browser completion '+n);
    await page.locator('#ticket-search').fill('Browser completion '+n);await searched;
    await page.waitForFunction(()=>document.querySelector('#tickets').getAttribute('aria-busy')==='false');
    const card=page.locator(`#tickets > .ticket[data-ticket-id="${ticket.id}"]`);await card.waitFor();
    await card.getByRole('button',{name:'Mark completed',exact:true}).click();await card.locator('.note-box textarea').fill('Browser saved resolution');
    const posts=[], requests=[], popups=[];
    const onRequest=req=>{if(new URL(req.url()).pathname.startsWith('/api/'))requests.push({method:req.method(),path:new URL(req.url()).pathname});if(req.method()==='POST')posts.push(req.url());};
    const onPage=p=>popups.push(p);context.on('request',onRequest);context.on('page',onPage);
    const responsePromise=page.waitForResponse(r=>r.url().endsWith(`/tickets/${ticket.id}/complete`));
    const start=performance.now();await card.locator('.note-confirm').click();const response=await responsePromise;assert.equal(response.status(),200);const responseMs=performance.now()-start;
    await page.locator(`.ticket[data-ticket-id="${ticket.id}"] .badge.Done`).waitFor();const confirmationMs=performance.now()-start;
    if(popups.length){for(const popup of popups){await popup.locator('#completed-log tbody tr').first().waitFor();await popup.waitForFunction(()=>document.querySelector('#weekly-chart')?.getAttribute('aria-busy')==='false');}}
    await page.waitForLoadState('networkidle');for(const popup of popups)await popup.waitForLoadState('networkidle');
    result.browser.push({responseMs,confirmationMs,apiRequests:requests.length,popupCount:popups.length,requests});
    assert.equal(posts.length,1);const persisted=await request(`/tickets/${ticket.id}`);assert.equal(persisted.data.ticket.status,'Done');assert.equal(persisted.data.ticket.resolution_note,'Browser saved resolution');
    context.off('request',onRequest);context.off('page',onPage);for(const popup of popups)await popup.close();
  }
  result.browserSummary={response:stats(result.browser.map(r=>r.responseMs)),confirmation:stats(result.browser.map(r=>r.confirmationMs)),apiRequests:stats(result.browser.map(r=>r.apiRequests)),popups:stats(result.browser.map(r=>r.popupCount))};
  assert.deepEqual(errors,[]);
  assert.equal(Number((await app.pool.query("SELECT count(*) FROM tickets WHERE title LIKE 'Benchmark %' OR title LIKE 'Browser completion %'")).rows[0].count),28);
  const locks=await app.pool.query("SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'");result.waitingLocksAtEnd=Number(locks.rows[0].count);assert.equal(result.waitingLocksAtEnd,0);
  if(process.env.TICKETING_PERFORMANCE_OUTPUT){mkdirSync(dirname(process.env.TICKETING_PERFORMANCE_OUTPUT),{recursive:true});writeFileSync(process.env.TICKETING_PERFORMANCE_OUTPUT,JSON.stringify(result,null,2)+'\n');}
  t.diagnostic(JSON.stringify({operations:Object.fromEntries(Object.entries(result.operations).map(([key,value])=>[key,{medianMs:value.medianMs,p95Ms:value.p95Ms,queries:value.queryCount.medianMs}])),browser:result.browserSummary}));
});
