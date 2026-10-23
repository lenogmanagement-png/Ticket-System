import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { monthlyCompletions, malaysiaMonth } from '../src/reports/monthlyCompletions.js';
import { capaV2App } from './capaV2Fixture.js';
import { chromium } from 'playwright-core';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { freePort } from './mockLenog.js';
import { isolatedTestEnvironment } from './isolatedEnvironment.js';
import { postgresSql } from '../src/postgresSql.js';

function fixture(t) {
  const db = new Database(':memory:'); t.after(() => db.close());
  db.exec(`CREATE TABLE tickets(id INTEGER PRIMARY KEY, completed_at TEXT, status TEXT, created_by INTEGER);
    CREATE TABLE ticket_events(ticket_id INTEGER, action TEXT, from_status TEXT, to_status TEXT, created_at TEXT);`);
  const add = (stamp, { status = 'Done', owner = 1, verified = true, duplicate = false, removed = false } = {}) => {
    const id = db.prepare('INSERT INTO tickets(completed_at,status,created_by) VALUES(?,?,?)').run(stamp, status, owner).lastInsertRowid;
    if (verified) {
      db.prepare("INSERT INTO ticket_events VALUES(?,'complete','In Progress','Done',?)").run(id, stamp);
      if (duplicate) db.prepare("INSERT INTO ticket_events VALUES(?,'close','Done','Closed',?)").run(id, stamp);
    }
    if (removed) db.prepare("INSERT INTO ticket_events VALUES(?,'admin_delete','Done','Done',?)").run(id, stamp);
    return id;
  };
  return { db, add };
}
const user = { id: 1, role: 'user' };
test('four Malaysia calendar groups cover every day in 28/29/30/31-day months and separate years', async t => {
  const { db, add } = fixture(t);
  for (const [year, month, days] of [[2025,2,28],[2024,2,29],[2026,4,30],[2026,1,31]]) {
    for (let day=1; day<=days; day++) add(`${year}-${String(month).padStart(2,'0')}-${String(day).padStart(2,'0')} 04:00:00`);
    const data = await monthlyCompletions(db, user, { month:String(month), year:String(year) });
    assert.deepEqual(data.weeks.map(w=>w.completed), [7,7,7,days-21]);
    assert.equal(data.weeks[3].end_day, days);
    assert.equal(data.total_completed, days);
    assert.equal(data.highest_completion.label, days===28?'Week 1':'Week 4');
    assert.equal(data.highest_completion.completed, Math.max(7,days-21));
    assert.equal(data.highest_tie_rule, 'Earliest week wins ties');
    assert.deepEqual(data.weeks.map(w=>w.label), ['Week 1','Week 2','Week 3','Week 4']);
  }
  assert.deepEqual((await monthlyCompletions(db,user,{month:'2',year:'2026'})).weeks.map(w=>w.completed), [0,0,0,0]);
});
test('actual timestamps, UTC+8 boundaries, status, ownership, removal, audit limitations and no duplicates', async t => {
  const { db, add } = fixture(t);
  add('2026-09-30 15:59:59'); // outside October
  add('2026-09-30 16:00:00'); // October 1
  add('2026-10-07 16:00:00', {status:'Closed',duplicate:true}); // October 8
  add('2026-10-14 16:00:00'); // October 15
  add('2026-10-21 16:00:00'); // October 22
  add('2026-10-31 15:59:59'); // October 31
  add('2026-10-31 16:00:00'); // November 1
  add('2025-10-02 01:00:00');
  add('2026-10-01 01:00:00',{owner:2});
  add('2030-01-01 00:00:00',{owner:2});
  add('2026-10-01 01:00:00',{status:'In Progress'}); // reopened; stale date cannot qualify
  add('2026-10-01 01:00:00',{removed:true});
  add('2026-10-01 01:00:00',{verified:false}); // legacy estimated date
  add(null); add('invalid'); add('2026-02-31 00:00:00');
  const estimated=add('2026-10-01 00:00:00');
  db.prepare("UPDATE ticket_events SET created_at='2026-09-01 00:00:00' WHERE ticket_id=?").run(estimated);
  const before = db.serialize();
  const data = await monthlyCompletions(db,user,{month:'10',year:'2026'});
  assert.deepEqual(data.weeks.map(w=>w.completed),[1,1,1,2]);
  assert.equal(data.excluded_unverified,5);
  assert.equal(data.total_completed,5);
  assert.equal(data.highest_completion.label,'Week 4');
  assert.ok(data.available_years.includes(2025));
  assert.ok(!data.available_years.includes(2030),'reporting years respect ownership');
  assert.ok((await monthlyCompletions(db,{id:2,role:'admin'},{month:'10',year:'2026'})).available_years.includes(2030));
  assert.deepEqual((await monthlyCompletions(db,{id:2,role:'personnel'},{month:'10',year:'2026'})).weeks.map(w=>w.completed),[2,1,1,2]);
  assert.deepEqual(db.serialize(),before);
  // An administrator's direct closure is an actual completion; normal closure alone is not proof of a legacy date.
  const direct=add('2026-10-01 00:00:00',{status:'Closed',verified:false});
  db.prepare("INSERT INTO ticket_events VALUES(?,'close','New','Closed','2026-10-01 00:00:00')").run(direct);
  assert.equal((await monthlyCompletions(db,user,{month:'10',year:'2026'})).weeks[0].completed,2);
});
test('Malaysia defaults cross UTC month/year boundaries and reject invalid filters', async t => {
  const {db}=fixture(t);
  assert.deepEqual(malaysiaMonth(new Date('2026-12-31T16:00:00Z')),{month:1,year:2027});
  const data=await monthlyCompletions(db,user,{},new Date('2026-10-31T16:00:00Z'));
  assert.equal(data.month,11);assert.equal(data.year,2026);
  assert.equal(data.total_completed,0);assert.equal(data.highest_completion,null);
  assert.deepEqual(data.available_years,[2026]);
  for (const query of [{month:'0'},{month:'13'},{year:'NaN'},{year:'999'},{month:['1']},{scope:'all'}]) {
    await assert.rejects(monthlyCompletions(db,user,query),{status:400});
  }
});

const executablePath=spawnSync('which',['chromium'],{encoding:'utf8'}).stdout.trim();
test('browser month/year filters, stale requests, mobile rendering, preserved register and exports', {timeout:90000,skip:!executablePath},async t=>{
  const app=await capaV2App(t);
  const add=(stamp,status='Done')=>{
    const id=app.db.prepare('INSERT INTO tickets(title,description,created_by,status,completed_at) VALUES(?,?,?,?,?)').run('Monthly fixture','Safe test',app.users.owner.id,status,stamp).lastInsertRowid;
    app.db.prepare('INSERT INTO ticket_events(ticket_id,action,from_status,to_status,actor_id,created_at) VALUES(?,?,?,?,?,?)').run(id,'complete','In Progress','Done',app.users.owner.id,stamp);
  };
  add('2026-10-01 00:00:00');add('2026-10-30 00:00:00','Closed');add('2025-10-08 00:00:00');
  const get=(path,actor='owner')=>fetch(app.origin+path,{headers:actor?{Cookie:app.users[actor].cookie}:{}});
  assert.equal((await get('/api/dashboard/weekly-completions',null)).status,401);
  assert.equal((await get('/api/dashboard/weekly-completions?month=13')).status,400);
  const browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:1440,height:1000}});
  await context.addCookies([{name:'connect.sid',value:app.users.owner.cookie.slice('connect.sid='.length),url:app.origin}]);
  const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(app.origin+'/?login=admin&view=dashboard');
  await page.locator('#weekly-chart svg').waitFor();
  const current=malaysiaMonth();
  assert.equal(await page.locator('#completion-month').inputValue(),String(current.month));
  assert.equal(await page.locator('#completion-year').inputValue(),String(current.year));
  const choose=async(month,year)=>{
    const response=page.waitForResponse(r=>r.url().includes('/weekly-completions?')&&new URL(r.url()).searchParams.get('month')===String(month)&&new URL(r.url()).searchParams.get('year')===String(year));
    await page.locator('#completion-month').selectOption(String(month));
    await page.locator('#completion-year').selectOption(String(year));
    const data=await (await response).json();
    await page.waitForFunction(()=>document.querySelector('#weekly-chart')?.getAttribute('aria-busy')==='false');
    return data;
  };
  assert.deepEqual((await choose(10,2026)).weeks.map(w=>w.completed),[1,0,0,1]);
  assert.equal(await page.locator('#weekly-chart .hit').count(),4);
  assert.match(await page.locator('#weekly-chart .hit').last().getAttribute('aria-label'),/22–31 October 2026/);
  assert.deepEqual((await choose(10,2025)).weeks.map(w=>w.completed),[0,1,0,0]);
  await choose(2,2026);assert.match(await page.locator('#weekly-notice').innerText(),/No tickets/);
  // Slow previous selection cannot overwrite the newly selected month.
  let release;const gate=new Promise(r=>{release=r;});
  await page.route('**/api/dashboard/weekly-completions?*',async route=>{
    if(new URL(route.request().url()).searchParams.get('month')==='1') await gate;
    await route.continue();
  });
  await page.locator('#completion-month').selectOption('1');await choose(10,2026);release();
  await page.unrouteAll({behavior:'wait'});
  await page.waitForFunction(()=>document.querySelector('#weekly-chart svg')?.getAttribute('aria-label').includes('October 2026'));
  const totals=await page.locator('#kpis .kpi-value').allTextContents();
  await page.locator('#log-filter [data-filter="completed"]').click();
  await page.waitForFunction(()=>document.querySelector('#log-filter .active')?.dataset.filter==='completed');
  assert.deepEqual(await page.locator('#kpis .kpi-value').allTextContents(),totals);
  assert.equal(await page.locator('#completion-month').inputValue(),'10');
  for(const theme of ['light','dark']) {
    if(await page.locator('html').getAttribute('data-theme')!==theme)await page.locator('#theme-toggle').click();
    for(const width of [1440,390,320]) {
      await page.setViewportSize({width,height:1000});
      await page.waitForTimeout(120);
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
      assert.equal(await page.locator('#weekly-chart').evaluate(el=>el.scrollWidth<=el.clientWidth),true);
      assert.equal(await page.locator('#weekly-chart .hit').count(),4);
    }
  }
  assert.equal((await get('/api/tickets/export.csv')).status,200);
  for(const path of ['/api/dashboard/summary.pdf','/api/capa/dashboard/summary.pdf']) {
    const response=await get(path);assert.equal(response.status,200);assert.match(response.headers.get('content-type'),/application\/pdf/);
  }
  await page.goto(app.origin+'/?login=admin&view=uauc-dashboard');
  assert.equal(await page.locator('#information-view .dashboard-export').isDisabled(),true);
  assert.deepEqual(errors,[]);
});

test('real workflow preserves completion on closure, excludes reopen and counts recompletion once', async t => {
  const app=await capaV2App(t);
  const id=app.db.prepare('INSERT INTO tickets(title,description,created_by,status) VALUES(?,?,?,?)').run('Workflow fixture','Safe test',app.users.owner.id,'In Progress').lastInsertRowid;
  const action=async name=>{
    const response=await fetch(`${app.origin}/api/tickets/${id}/${name}`,{method:'POST',headers:{Cookie:app.users.admin.cookie,'Content-Type':'application/json',Origin:app.origin},body:JSON.stringify({note:'Fixture workflow'})});
    assert.equal(response.status,200);return (await response.json()).ticket;
  };
  const count=async()=>{
    const response=await fetch(app.origin+'/api/dashboard/weekly-completions',{headers:{Cookie:app.users.owner.cookie}});
    assert.equal(response.status,200);return (await response.json()).weeks.reduce((sum,w)=>sum+w.completed,0);
  };
  const done=await action('complete');assert.ok(done.completed_at);assert.equal(await count(),1);
  const closed=await action('close');assert.equal(closed.completed_at,done.completed_at);assert.equal(await count(),1);
  assert.equal((await action('reopen')).completed_at,null);assert.equal(await count(),0);
  await action('complete');assert.equal(await count(),1);
});

const postgresAvailable=spawnSync('initdb',['--version']).status===0;
test('PostgreSQL executes the scoped completion query with identical four-group results', {skip:!postgresAvailable,timeout:60000}, async t=>{
  const root=mkdtempSync(join(tmpdir(),'monthly-completion-pg-')),data=join(root,'data'),port=await freePort();
  let running=false,pool;
  const command=(cmd,args)=>{const result=spawnSync(cmd,args,{env:isolatedTestEnvironment(),encoding:'utf8',timeout:30000});assert.equal(result.status,0,result.stderr);};
  t.after(async()=>{await pool?.end();if(running)command('pg_ctl',['-D',data,'-m','fast','-w','stop']);rmSync(root,{recursive:true,force:true});});
  command('initdb',['-D',data,'--auth=trust','-U','monthlytest','--no-locale']);
  command('pg_ctl',['-D',data,'-l',join(root,'postgres.log'),'-o',`-p ${port} -h 127.0.0.1 -k ${root}`,'-w','start']);running=true;
  pool=new pg.Pool({connectionString:`postgresql://monthlytest@127.0.0.1:${port}/postgres`});
  await pool.query(`CREATE TABLE tickets(id SERIAL PRIMARY KEY,completed_at TEXT,status TEXT,created_by INTEGER);
    CREATE TABLE ticket_events(ticket_id INTEGER,action TEXT,from_status TEXT,to_status TEXT,created_at TEXT);
    INSERT INTO tickets(completed_at,status,created_by) VALUES
      ('2026-09-30 16:00:00','Done',1),('2026-10-07 16:00:00','Closed',1),
      ('2026-10-14 16:00:00','Done',1),('2026-10-21 16:00:00','Done',1),
      ('2026-10-31 15:59:59','Closed',1),('2026-10-31 16:00:00','Done',1),
      ('2025-10-01 00:00:00','Done',1),('2026-10-01 00:00:00','Done',2),
      ('2026-10-01 00:00:00','In Progress',1),('2026-10-01 00:00:00','Done',1);
    INSERT INTO ticket_events SELECT id,'complete','In Progress','Done',completed_at FROM tickets;
    INSERT INTO ticket_events VALUES(10,'admin_delete','Done','Done',NULL),(2,'close','Done','Closed',NULL);`);
  const db={prepare:sql=>({all:async(...params)=>(await pool.query(postgresSql(sql),params)).rows})};
  const result=await monthlyCompletions(db,user,{month:'10',year:'2026'});
  assert.deepEqual(result.weeks.map(w=>w.completed),[1,1,1,2]);
  assert.deepEqual((await monthlyCompletions(db,{id:1,role:'admin'},{month:'10',year:'2026'})).weeks.map(w=>w.completed),[2,1,1,2]);
});

test('monthly analytics KPI/table agreement, available years, local toggles, ties, themes and mobile', {timeout:90000,skip:!executablePath}, async t=>{
  const app=await capaV2App(t);
  const insert=(date,count)=>{for(let i=0;i<count;i++){
    const id=app.db.prepare('INSERT INTO tickets(title,description,created_by,status,completed_at) VALUES(?,?,?,?,?)').run('Analytics fixture','Safe test',app.users.owner.id,'Done',date).lastInsertRowid;
    app.db.prepare("INSERT INTO ticket_events(ticket_id,action,from_status,to_status,actor_id,created_at) VALUES(?,'complete','In Progress','Done',?,?)").run(id,app.users.owner.id,date);
  }};
  insert('2026-10-01 04:00:00',3);insert('2026-10-08 04:00:00',1);insert('2026-10-15 04:00:00',3);insert('2026-10-31 04:00:00',2);
  insert('2025-10-10 04:00:00',1);
  const before=JSON.stringify(['tickets','ticket_events'].map(table=>app.db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()));
  const browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:1440,height:1000}});await context.addCookies([{name:'connect.sid',value:app.users.owner.cookie.slice('connect.sid='.length),url:app.origin}]);
  const page=await context.newPage(),errors=[],writes=[];page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>{if(['POST','PUT','PATCH','DELETE'].includes(r.method())&&!r.url().endsWith('/api/auth/activity'))writes.push(r.url());});
  await page.goto(app.origin+'/?login=admin&view=dashboard');await page.locator('#weekly-chart svg').waitFor();
  const card=page.locator('#completion-analytics'),toggle=card.locator('#weekly-view-toggle');
  assert.deepEqual(await page.locator('#completion-year option').allTextContents(),['2026','2025']);
  const response=page.waitForResponse(r=>r.url().includes('/weekly-completions?')&&new URL(r.url()).searchParams.get('month')==='10'&&new URL(r.url()).searchParams.get('year')==='2026');
  await page.locator('#completion-month').selectOption('10');await response;
  await page.waitForFunction(()=>document.querySelector('#weekly-chart')?.getAttribute('aria-busy')==='false');
  assert.equal(await card.locator('#weekly-total').textContent(),'9');assert.equal(await card.locator('#weekly-highest').textContent(),'Week 1');
  assert.equal(await card.locator('#weekly-highest-count').textContent(),'3 tickets · 1–7');
  assert.match(await card.locator('.weekly-timezone').textContent(),/Ties: earliest week/);
  assert.equal(await card.locator('#weekly-chart .hit').count(),4);
  await card.locator('#weekly-chart .hit').last().focus();assert.equal(await page.locator('#tooltip').innerText(),'Week 4 (22–31 October 2026): 2 completed tickets');
  await page.keyboard.press('Escape');assert.equal(await page.locator('#tooltip').isVisible(),false);
  let requests=0,navigations=0;const requestListener=r=>{if(r.url().includes('/api/'))requests++;};page.on('request',requestListener);page.on('framenavigated',()=>navigations++);
  await toggle.focus();await page.keyboard.press('Enter');await page.waitForTimeout(80);
  assert.equal(requests,0);assert.equal(navigations,0);page.off('request',requestListener);
  assert.equal(await card.locator('#weekly-chart').isVisible(),false);assert.equal(await toggle.innerText(),'Chart');
  const rows=card.locator('#weekly-table tbody tr');assert.equal(await rows.count(),4);
  assert.deepEqual(await rows.locator('td.num').allTextContents(),['3','1','3','2']);
  assert.equal(await card.locator('#weekly-table tfoot td').textContent(),'9');
  assert.match(await rows.last().innerText(),/22–31 October 2026/);
  const yearResponse=page.waitForResponse(r=>r.url().includes('/weekly-completions?')&&new URL(r.url()).searchParams.get('year')==='2025');
  await page.locator('#completion-year').selectOption('2025');await yearResponse;
  await page.waitForFunction(()=>document.querySelector('#weekly-total')?.textContent==='1');
  assert.equal(await card.locator('#weekly-table').isVisible(),true);assert.equal(await card.locator('#weekly-highest').textContent(),'Week 2');
  assert.deepEqual(await rows.locator('td.num').allTextContents(),['0','1','0','0']);
  await toggle.click();assert.equal(await page.locator('#completion-year').inputValue(),'2025');assert.equal(await page.locator('#completion-month').inputValue(),'10');
  const filter=page.waitForResponse(r=>r.url().includes('/api/dashboard?')&&new URL(r.url()).searchParams.get('register_filter')==='completed');await page.locator('#log-filter [data-filter="completed"]').click();await filter;
  await page.waitForFunction(()=>document.querySelector('#weekly-chart')?.getAttribute('aria-busy')==='false');
  await toggle.click();assert.equal(await page.locator('#log-filter .active').getAttribute('data-filter'),'completed');
  assert.equal(await page.locator('#completion-year').inputValue(),'2025');
  for(const theme of ['light','dark']){
    if(await page.locator('html').getAttribute('data-theme')!==theme)await page.locator('#theme-toggle').click();
    for(const width of [1440,390,320]){
      await page.setViewportSize({width,height:1000});
      for(const view of ['table','chart']){
        if((await card.locator('#weekly-table').isVisible())!==(view==='table'))await toggle.click();
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,`${theme}/${width}/${view}`);
        assert.equal(await card.evaluate(el=>el.scrollWidth<=el.clientWidth),true);
      }
    }
  }
  assert.deepEqual(JSON.stringify(['tickets','ticket_events'].map(table=>app.db.prepare(`SELECT * FROM ${table} ORDER BY id`).all())),before);
  assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);
});

test('monthly endpoint failures never display zero as data, show retry, recover, and identify historical exclusions', {timeout:60000,skip:!executablePath}, async t=>{
  const app=await capaV2App(t),browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
  const context=await browser.newContext();await context.addCookies([{name:'connect.sid',value:app.users.owner.cookie.slice('connect.sid='.length),url:app.origin}]);
  const page=await context.newPage();
  let status=404;
  await page.route('**/api/dashboard/weekly-completions?*',route=>status?route.fulfill({status,json:{error:status===404?'Not found.':'Fixture service unavailable'}}):route.continue());
  await page.goto(app.origin+'/?login=admin&view=dashboard');
  const card=page.locator('#completion-analytics'),retry=card.locator('#weekly-retry');await retry.waitFor();
  assert.match(await card.locator('#weekly-notice').innerText(),/endpoint is unavailable/);
  assert.equal(await card.locator('#weekly-summary').isVisible(),false);assert.equal(await card.locator('#weekly-total').textContent(),'—');
  assert.equal(await card.locator('#weekly-chart svg').count(),0);assert.equal(await card.locator('#weekly-view-toggle').isDisabled(),true);
  status=503;await retry.click();await retry.waitFor();assert.match(await card.locator('#weekly-notice').innerText(),/Unable to load monthly completions/);
  status=0;await retry.click();await card.locator('#weekly-chart svg').waitFor();
  assert.equal(await card.locator('#weekly-total').textContent(),'0');assert.equal(await card.locator('#weekly-highest').textContent(),'—');
  assert.equal(await card.locator('#weekly-highest-count').textContent(),'No completions');
  assert.match(await card.locator('#weekly-notice').innerText(),/No tickets completed/);assert.equal(await retry.isVisible(),false);
  await card.locator('#weekly-view-toggle').click();assert.deepEqual(await card.locator('#weekly-table tbody td.num').allTextContents(),['0','0','0','0']);
  assert.equal(await card.locator('#weekly-table tfoot td').textContent(),'0');
  app.db.prepare('INSERT INTO tickets(title,description,created_by,status,completed_at) VALUES(?,?,?,?,?)').run('Unverified historical completion','Safe fixture',app.users.owner.id,'Done','2026-10-01 00:00:00');
  const updated=page.waitForResponse(r=>r.url().includes('/weekly-completions?'));await page.locator('#completion-month').selectOption('10');await updated;
  await card.locator('#weekly-data-note').waitFor();assert.match(await card.locator('#weekly-data-note').innerText(),/lack a verifiable completion date/);
  assert.match(await card.locator('#weekly-notice').innerText(),/No verified completions/);
});
