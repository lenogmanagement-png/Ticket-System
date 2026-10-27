import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { ticketPerformance, performanceRegression } from '../src/reports/ticketPerformance.js';
import { capaV2App } from './capaV2Fixture.js';

const now = Date.parse('2026-05-15T00:00:00Z'), user = { id: 1, role: 'user' };
function fixture(t) {
  const db = new Database(':memory:'); t.after(() => db.close());
  db.exec(`CREATE TABLE tickets(id INTEGER PRIMARY KEY, created_at TEXT, completed_at TEXT, status TEXT, priority TEXT, created_by INTEGER);
    CREATE TABLE ticket_events(id INTEGER PRIMARY KEY, ticket_id INTEGER, action TEXT, from_status TEXT, to_status TEXT, created_at TEXT);`);
  const event = (id, action, from, to, at) => db.prepare('INSERT INTO ticket_events(ticket_id,action,from_status,to_status,created_at) VALUES(?,?,?,?,?)').run(id,action,from,to,at);
  const add = (created, completed = null, {priority='High', owner=1, status=completed?'Done':'New', verified=true} = {}) => {
    const id = db.prepare('INSERT INTO tickets(created_at,completed_at,status,priority,created_by) VALUES(?,?,?,?,?)').run(created,completed,status,priority,owner).lastInsertRowid;
    if(completed && verified) event(id,'complete','In Progress','Done',completed);
    return id;
  };
  return {db,add,event};
}
test('actual timestamps, end-period stock, reopening, exact SLA thresholds, missing evidence, visibility and read-only analytics', async t => {
  const {db,add,event} = fixture(t);
  add('2026-01-01 00:00:00','2026-01-06 00:00:00'); // exactly 5 days: compliant
  add('2026-01-10 00:00:00','2026-02-01 00:00:00');
  const reopened = add('2026-01-12 00:00:00',null,{status:'In Progress'});
  event(reopened,'complete','In Progress','Done','2026-01-15 00:00:00');
  event(reopened,'reopen','Done','In Progress','2026-02-03 00:00:00');
  add('2026-01-20 00:00:00',null,{priority:'Low'});
  add('2026-02-01 00:00:00','2026-02-11 00:00:00',{priority:'Medium'});
  add('2026-03-01 00:00:00','2026-03-31 00:00:00',{priority:'Low'});
  add('2026-01-01 00:00:00','2026-01-02 00:00:00',{verified:false});
  add('invalid'); add('2026-01-01 00:00:00',null,{owner:2});
  const removed = add('2026-01-01 00:00:00'); event(removed,'admin_delete','New','New','2026-01-02 00:00:00');
  const before = db.serialize();
  const d = await ticketPerformance(db,user,{group:'monthly',year:'2026'},now);
  assert.equal(d.points.length,5); assert.equal(d.excluded,2);
  assert.deepEqual(d.points.map(p=>p.created),[5,1,1,0,0]);
  assert.deepEqual(d.points.map(p=>p.completed),[2,2,1,0,0]);
  assert.deepEqual(d.points.map(p=>p.backlog),[2,2,2,2,2]);
  assert.deepEqual(d.points.map(p=>p.overdue),[1,2,2,2,2]);
  assert.equal(d.points[0].resolution,4); assert.equal(d.points[1].resolution,16);
  assert.equal(d.points[0].sla,100); assert.equal(d.points[1].sla,50); assert.equal(d.points[2].sla,100);
  assert.equal(d.points[3].resolution,null); assert.equal(d.points[3].sla,null);
  assert.equal(d.points.at(-1).partial,true); assert.equal(d.points.at(-1).regression_eligible,false);
  assert.equal(d.regressions.backlog.samples,3);
  assert.deepEqual(db.serialize(),before);
  const all = await ticketPerformance(db,{role:'personnel'},{group:'monthly',year:'2026'},now);
  assert.equal(all.points[0].created,6);
  const boundary = add('2026-03-31 16:00:00');
  const april = await ticketPerformance(db,user,{group:'weekly',year:'2026',month:'4'},now);
  assert.equal(april.points.reduce((n,p)=>n+p.created,0),1); assert.equal(april.points[0].created,1);
  assert.equal(april.points[0].regression_eligible,false);
  assert.ok(boundary);
});
test('regression direction, tolerance, gaps, incomplete history and empty/future data', async t => {
  const series = ys => ys.map((y,i)=>({resolution:y, sla:y, regression_eligible:i!==3}));
  assert.equal(performanceRegression(series([6,4,2,999]),'resolution').classification,'Improving');
  assert.equal(performanceRegression(series([90,93,96,0]),'sla',true).classification,'Improving');
  assert.equal(performanceRegression(series([1,1.05,1.1,999]),'resolution').classification,'Stable');
  assert.equal(performanceRegression(series([1,3,5,0]),'resolution').classification,'Declining');
  assert.equal(performanceRegression(series([1,null,3,0]),'resolution'),null);
  const {db} = fixture(t);
  for (const group of ['weekly','monthly','yearly']) {
    const d = await ticketPerformance(db,user,{group,month:'5',year:'2026'},now);
    assert.ok(Object.values(d.regressions).every(v=>v===null));
    assert.ok(d.points.every(p=>p.sla===null && p.resolution===null && p.backlog===0));
  }
  assert.equal((await ticketPerformance(db,user,{year:'2027'},now)).points.length,0);
  for(const q of [{month:'13'},{year:'x'},{group:'daily'},{system:'CAPA'},{month:['1']}]) await assert.rejects(ticketPerformance(db,user,q,now),{status:400});
});
test('missing completion/reopen cycle boundaries are disclosed rather than inventing historical stock', async t => {
  const {db,add,event}=fixture(t);
  const id=add('2026-01-01 00:00:00',null,{status:'In Progress'});
  event(id,'reopen','Done','In Progress','2026-02-01 00:00:00');
  const d=await ticketPerformance(db,user,{group:'monthly',year:'2026'},now);
  assert.equal(d.excluded,1);assert.equal(d.points[0].created,1);
  assert.ok(d.points.every(p=>p.backlog===0&&p.completed===0&&p.resolution===null));
});
const executablePath = spawnSync('which',['chromium'],{encoding:'utf8'}).stdout.trim();
const snapshot = app => JSON.stringify(['tickets','ticket_events','ticket_comments','ticket_attachments'].map(table=>app.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
test('DEV endpoint and all indicators: scope, filters, local switching, regression, responsive themes, preserved KPIs and data', {timeout:90000,skip:!executablePath}, async t => {
  const app = await capaV2App(t);
  for(let m=1;m<=4;m++) {
    const stamp = `2026-${String(m).padStart(2,'0')}-02 00:00:00`, end=`2026-${String(m).padStart(2,'0')}-04 00:00:00`;
    const id=app.db.prepare("INSERT INTO tickets(title,description,created_by,status,priority,created_at,completed_at) VALUES('Performance fixture','Test',?,'Done','High',?,?)").run(app.users.owner.id,stamp,end).lastInsertRowid;
    app.db.prepare("INSERT INTO ticket_events(ticket_id,action,from_status,to_status,actor_id,created_at) VALUES(?,'complete','In Progress','Done',?,?)").run(id,app.users.admin.id,end);
  }
  app.db.prepare("INSERT INTO tickets(title,description,created_by) VALUES('Private','Test',?)").run(app.users.outsider.id);
  const before=snapshot(app),browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']}); t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:1440,height:1000}});
  await context.addCookies([{name:'connect.sid',value:app.users.owner.cookie.slice('connect.sid='.length),url:app.origin}]);
  const baseline=await (await context.request.get(app.origin+'/api/dashboard')).json();
  assert.equal((await fetch(app.origin+'/api/dashboard/performance-trend')).status,401);
  const response=await context.request.get(app.origin+'/api/dashboard/performance-trend?group=monthly&year=2026');
  assert.equal(response.status(),200); assert.match(response.headers()['cache-control'],/no-store/);
  const actual=await response.json(); assert.equal(actual.points.reduce((n,p)=>n+p.created,0),4);
  const page=await context.newPage(), errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(app.origin+'/?login=admin&view=dashboard'); await page.locator('#performance-chart svg').waitFor();
  const waitGroup=page.waitForResponse(r=>r.url().includes('/performance-trend?')&&r.url().includes('group=monthly'));
  await page.locator('#performance-group').selectOption('monthly'); await waitGroup;
  await page.waitForFunction(()=>document.querySelector('#performance-chart .performance-regression'));
  const kpis=await page.locator('#kpis').innerText(), status=await page.locator('#ticket-status-chart').innerText(), category=await page.locator('#ticket-category-chart').innerText();
  let navigations=0,requests=0;page.on('framenavigated',()=>navigations++);page.on('request',r=>{if(r.url().includes('/api/'))requests++;});
  for(const key of ['volume','resolution','overdue','backlog','sla']) {
    await page.locator('#performance-indicator').selectOption(key);
    assert.equal(await page.locator('#performance-chart > svg').count(),1);
    assert.equal(await page.locator('#performance-chart > svg > path:not(.performance-regression)').count(),key==='volume'?2:1);
    assert.doesNotMatch(await page.locator('#performance-chart').innerHTML(),/NaN|Infinity/);
    assert.match(await page.locator('#performance-interpretation').innerText(),key==='volume'?/volume/:/Improving|Stable|Declining/);
  }
  assert.equal(navigations,0);assert.equal(requests,0);
  await page.locator('#performance-chart circle').first().focus();assert.equal(await page.locator('#tooltip').isVisible(),true);await page.keyboard.press('Escape');
  for(const theme of ['light','dark']) {
    if(await page.locator('html').getAttribute('data-theme')!==theme)await page.locator('#theme-toggle').click();
    for(const width of [1440,900,390,320]) {
      await page.setViewportSize({width,height:1000});
      await page.waitForTimeout(120);
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,`${theme}/${width}`);
      assert.equal(await page.locator('#ticket-performance').evaluate(el=>el.scrollWidth<=el.clientWidth),true);
      const order=await page.evaluate(()=>{const a=document.querySelector('#ticket-performance');return !!(document.querySelector('#ticket-category-card').compareDocumentPosition(a)&Node.DOCUMENT_POSITION_FOLLOWING)&&a.nextElementSibling.querySelector('h2').textContent==='Request register';});
      assert.equal(order,true);
      mkdirSync('generated-artifacts/ticket-performance',{recursive:true});
      if(width===1440||width===320)await page.locator('#ticket-performance').screenshot({path:`generated-artifacts/ticket-performance/${theme}-${width}.png`});
    }
  }
  const change=page.waitForResponse(r=>r.url().includes('/performance-trend?')&&r.url().includes('month=2'));
  await page.locator('#completion-month').selectOption('2');await change;
  await page.locator('#performance-group').selectOption('weekly');
  await page.waitForFunction(()=>document.querySelector('#performance-note').textContent.includes('Selected month'));
  const after=await (await context.request.get(app.origin+'/api/dashboard')).json();
  assert.deepEqual(after,baseline);assert.equal(await page.locator('#kpis').innerText(),kpis);
  assert.equal(await page.locator('#ticket-status-chart').innerText(),status);assert.equal(await page.locator('#ticket-category-chart').innerText(),category);
  assert.equal(snapshot(app),before);assert.deepEqual(errors,[]);assert.equal(navigations,0);
});

test('DEV performance errors clear failed data, retry recovers, and late filter responses cannot overwrite newer filters', {timeout:60000,skip:!executablePath}, async t => {
  const app=await capaV2App(t),browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
  const context=await browser.newContext();await context.addCookies([{name:'connect.sid',value:app.users.owner.cookie.slice('connect.sid='.length),url:app.origin}]);
  const page=await context.newPage();let fail=true;
  await page.route('**/api/dashboard/performance-trend?*', async route => {
    if(fail)return route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'Temporary test outage'})});
    const month=new URL(route.request().url()).searchParams.get('month');
    if(month==='1')await new Promise(resolve=>setTimeout(resolve,400));
    await route.continue();
  });
  await page.goto(app.origin+'/?login=admin&view=dashboard');await page.locator('#performance-retry').waitFor();
  assert.equal(await page.locator('#performance-chart svg').count(),0);
  assert.match(await page.locator('#performance-notice').innerText(),/Unable to refresh/);
  fail=false;await page.locator('#performance-retry').click();await page.locator('#performance-chart svg').waitFor();
  await page.locator('#completion-month').selectOption('1');await page.locator('#completion-month').selectOption('2');
  await page.waitForFunction(()=>document.querySelector('#performance-chart text:last-child')?.textContent.includes('Feb'));
  await page.waitForTimeout(600);assert.match(await page.locator('#performance-chart text').last().textContent(),/Feb/);
  const yearly=page.waitForResponse(r=>r.url().includes('/performance-trend?')&&r.url().includes('group=yearly'));
  await page.locator('#performance-group').selectOption('yearly');await yearly;
  await page.waitForFunction(()=>document.querySelector('#performance-note').textContent.includes('Ten years'));
  await page.locator('#completion-year').selectOption({index:0});await page.locator('#dashboard-reset').click();
  assert.equal(await page.locator('#performance-indicator').inputValue(),'volume');
  assert.equal(await page.locator('#performance-group').inputValue(),'weekly');
});

test('PostgreSQL executes the new scoped read-only trend queries with SQLite-equivalent values', {timeout:60000,skip:spawnSync('initdb',['--version']).status!==0}, async t => {
  const {mkdtempSync,rmSync}=await import('node:fs'),{tmpdir}=await import('node:os'),{join}=await import('node:path');
  const {default:pg}=await import('pg'),{freePort}=await import('./mockLenog.js'),{isolatedTestEnvironment}=await import('./isolatedEnvironment.js'),{postgresSql}=await import('../src/postgresSql.js');
  const root=mkdtempSync(join(tmpdir(),'performance-pg-')),directory=join(root,'data'),port=await freePort();let pool,running=false;
  const command=(cmd,args)=>{const r=spawnSync(cmd,args,{env:isolatedTestEnvironment(),encoding:'utf8',timeout:30000});assert.equal(r.status,0,r.stderr);};
  t.after(async()=>{await pool?.end();if(running)command('pg_ctl',['-D',directory,'-m','fast','-w','stop']);rmSync(root,{recursive:true,force:true});});
  command('initdb',['-D',directory,'--auth=trust','-U','performancetest','--no-locale']);
  command('pg_ctl',['-D',directory,'-l',join(root,'postgres.log'),'-o',`-p ${port} -h 127.0.0.1 -k ${root}`,'-w','start']);running=true;
  pool=new pg.Pool({connectionString:`postgresql://performancetest@127.0.0.1:${port}/postgres`});
  await pool.query(`CREATE TABLE tickets(id SERIAL PRIMARY KEY,created_at TEXT,completed_at TEXT,status TEXT,priority TEXT,created_by INTEGER);
    CREATE TABLE ticket_events(id SERIAL PRIMARY KEY,ticket_id INTEGER,action TEXT,from_status TEXT,to_status TEXT,created_at TEXT);
    INSERT INTO tickets(created_at,completed_at,status,priority,created_by) VALUES
    ('2026-01-01 00:00:00','2026-01-06 00:00:00','Done','High',1),
    ('2026-01-01 00:00:00',NULL,'New','Low',2);
    INSERT INTO ticket_events(ticket_id,action,from_status,to_status,created_at) VALUES(1,'complete','In Progress','Done','2026-01-06 00:00:00');`);
  const db={prepare:sql=>({all:async(...params)=>(await pool.query(postgresSql(sql),params)).rows})};
  const {db:sqlite,add}=fixture(t);add('2026-01-01 00:00:00','2026-01-06 00:00:00');add('2026-01-01 00:00:00',null,{owner:2,priority:'Low'});
  for(const actor of [user,{role:'admin'}])for(const group of ['weekly','monthly','yearly']) {
    const q={month:'1',year:'2026',group};
    assert.deepEqual(await ticketPerformance(db,actor,q,now),await ticketPerformance(sqlite,actor,q,now));
  }
});
