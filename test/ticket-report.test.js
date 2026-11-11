import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { PDFDocument } from 'pdf-lib';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { chromium } from 'playwright-core';
import { capaV2App } from './capaV2Fixture.js';
import { ticketReportPreview, ticketSummaryPdf } from '../src/reports/ticketSummary.js';
import { ticketManagementPdf } from '../src/reports/ticketManagementPdf.js';
import { issueFixtureSession } from './fixtureSession.js';

const artifacts=new URL('../generated-artifacts/ticket-report/',import.meta.url);mkdirSync(artifacts,{recursive:true});
const snapshot=app=>JSON.stringify(['tickets','ticket_events','ticket_comments','ticket_attachments','users'].map(name=>app.db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()));
const get=(app,path,actor='owner')=>fetch(app.origin+path,{headers:actor?{Cookie:app.users[actor].cookie}:{}});
function extract(bytes,name){const path=new URL(name,artifacts);writeFileSync(path,bytes);return execFileSync('pdftotext',['-layout',path.pathname,'-'],{encoding:'utf8'});}
function populate(app,count=8){
  const add=app.db.prepare('INSERT INTO tickets(title,description,created_by,status,priority,department,category,created_at,completed_at) VALUES(?,?,?,?,?,?,?,?,?)');
  for(let i=0;i<count;i++){
    const month=String(i%4+1).padStart(2,'0'),created=`2026-${month}-01 00:00:00`,end=i%2?`2026-${month}-04 00:00:00`:null;
    const id=add.run(`Report fixture ${i}`, 'PRIVATE_REPORT_DESCRIPTION',app.users.owner.id,end?'Done':'New',i%3?'High':'Low',i%2?'HR':'Operations','System Failure',created,end).lastInsertRowid;
    if(end)app.db.prepare("INSERT INTO ticket_events(ticket_id,action,from_status,to_status,actor_id,created_at) VALUES(?,'complete','In Progress','Done',?,?)").run(id,app.users.admin.id,end);
  }
  add.run('RESTRICTED_MARKER','Private',app.users.outsider.id,'New','High','Restricted','Other','2026-01-01 00:00:00',null);
  const removed=add.run('REMOVED_MARKER','Private',app.users.owner.id,'New','High','HR','Other','2026-01-01 00:00:00',null).lastInsertRowid;
  app.db.prepare("INSERT INTO ticket_events(ticket_id,action,to_status,actor_id) VALUES(?,'admin_delete','New',?)").run(removed,app.users.admin.id);
}

test('preview and PDF share period KPIs, verified SLA, filters, timestamps, scoped register and a session-bound read-only snapshot', {timeout:90000},async t=>{
  const app=await capaV2App(t);populate(app,65);const before=snapshot(app);
  assert.equal((await get(app,'/api/dashboard/report-preview',null)).status,401);
  for(const query of ['scope=all','system=CAPA','department[x]=HR','month=13','group=daily','indicator=bad','register_filter=bad'])assert.equal((await get(app,`/api/dashboard/report-preview?${query}`)).status,400);
  const r=await get(app,'/api/dashboard/report-preview?group=monthly&year=2026&month=2');assert.equal(r.status,200);assert.match(r.headers.get('cache-control'),/no-store/);
  const report=await r.json();assert.equal(report.totals.total,16);assert.equal(report.totals.completed,16);assert.equal(report.totals.open,0);assert.equal(report.totals.avg_hours_to_complete,72);
  assert.equal(report.distributions.status.reduce((n,r)=>n+r[1],0),16);assert.equal(report.register.length,16);
  assert.equal(report.sla.compliance,100);assert.equal(report.sla.average_verified_days,3);assert.equal(report.sla.assessed,16);
  assert.equal(report.performance.points.length,1);assert.equal(report.timeZone,'Asia/Kuching');
  assert.doesNotMatch(JSON.stringify(report),/RESTRICTED_MARKER|REMOVED_MARKER|PRIVATE_REPORT_DESCRIPTION/);
  const download=await get(app,`/api/dashboard/summary.pdf?${new URLSearchParams({snapshot:report.snapshot,indicator:'sla'})}`);assert.equal(download.status,200);
  const bytes=Buffer.from(await download.arrayBuffer()),text=extract(bytes,'Scoped-Management-Report.pdf');
  assert.match(text,/SLA Compliance Rate/);assert.match(text,/16 matching records/);assert.match(text,/Report fixture 61/);assert.match(text,/Asia\/Kuching/);assert.doesNotMatch(text,/cannot be assessed: no|RESTRICTED_MARKER|REMOVED_MARKER|PRIVATE_REPORT_DESCRIPTION/);
  const pdf=await PDFDocument.load(bytes);assert.ok(pdf.getPageCount()>2);assert.ok(pdf.getPages().every(p=>p.getWidth()>p.getHeight()));
  for(let i=1;i<=pdf.getPageCount();i++)assert.ok(text.includes(`Page ${i} of ${pdf.getPageCount()}`));
  assert.match(text,/February 2026/);assert.doesNotMatch(text,/all time/);
  const filtered=await (await get(app,'/api/dashboard/report-preview?register_filter=completed&register_q=fixture%201&group=monthly&year=2026&month=2')).json();
  assert.equal(filtered.register.length,3);assert.equal(filtered.totals.total,16);
  assert.equal((await get(app,`/api/dashboard/summary.pdf?snapshot=${encodeURIComponent(report.snapshot)}`,'outsider')).status,403);
  const otherSession=issueFixtureSession(app.db,app.users.owner.id,app.secret);
  assert.equal((await fetch(app.origin+`/api/dashboard/summary.pdf?snapshot=${encodeURIComponent(report.snapshot)}`,{headers:{Cookie:otherSession}})).status,403);
  assert.equal((await get(app,`/api/dashboard/summary.pdf?snapshot=${encodeURIComponent(report.snapshot)}&year=2025`)).status,400);
  assert.equal(snapshot(app),before);
  app.db.prepare("UPDATE tickets SET title='Changed after preview' WHERE id=?").run(report.register[0].id);
  assert.equal((await get(app,`/api/dashboard/summary.pdf?snapshot=${encodeURIComponent(report.snapshot)}`)).status,409);
});

test('fixed snapshot time keeps deadline crossings consistent and expired/tampered receipts fail safely',async t=>{
  const app=await capaV2App(t),at=Date.parse('2026-05-01T00:00:00Z'),user={id:app.users.owner.id,role:'user'};
  const created='2026-04-26 00:00:00';
  app.db.prepare("INSERT INTO tickets(title,description,created_by,priority,created_at) VALUES('Exact deadline','Test',?,'High',?)").run(user.id,created);
  const model=await ticketReportPreview(app.db,user,{group:'monthly',year:'2026',month:'4'},'same-session',at);
  assert.equal(model.totals.overdue,0);assert.equal(model.totals.near_due,1);
  assert.ok((await ticketSummaryPdf(app.db,user,{snapshot:model.snapshot},'same-session',at+60000)).length>1000);
  await assert.rejects(ticketSummaryPdf(app.db,user,{snapshot:model.snapshot},'same-session',at+16*60000),{status:409});
  await assert.rejects(ticketSummaryPdf(app.db,user,{snapshot:model.snapshot+'a'},'same-session',at),{status:403});
  await assert.rejects(ticketSummaryPdf(app.db,user,{snapshot:model.snapshot},'different-session',at),{status:403});
});

test('A4 vector report handles empty, small, huge titles, long distribution labels and every record with safe continuation headers', {timeout:120000},async t=>{
  const app=await capaV2App(t),user={id:app.users.owner.id,role:'user'};
  const base=await ticketReportPreview(app.db,user,{group:'monthly',year:'2026',month:'2'},'test');
  for(const count of [0,2,350]){
    const report=structuredClone(base);report.indicator='volume';report.indicator_title='Tickets Created vs Completed';
    report.register=Array.from({length:count},(_,i)=>({id:i+1,title:i===0&&count===350?'Long Unicode café title '.repeat(700)+'END_OF_LONG_TITLE':`Complete record ${i+1}`,department:'Operations',priority:'High',status:'New',requested:'1 Jan 2026, 08:00:00 MYT (UTC+8)',resolved:'—'}));
    if(count===350){report.distributions.category=Array.from({length:27},(_,i)=>[i===0?'Long category name '.repeat(90)+'END_OF_CATEGORY':`Category ${i}`,i+1]);report.distributions.department=Array.from({length:18},(_,i)=>[`Department ${i}`,i+1]);}
    const bytes=await ticketManagementPdf(report),text=extract(bytes,`Pagination-${count}.pdf`),pdf=await PDFDocument.load(bytes);
    if(count<=2)assert.equal(pdf.getPageCount(),2,'empty and small reports stay compact');
    if(count===350){assert.ok(pdf.getPageCount()>10);assert.match(text,/END_OF_LONG_TITLE/);assert.match(text,/END_OF_CATEGORY/);for(let i=2;i<=count;i++)assert.ok(text.includes(`Complete record ${i}`));}
    const parsed=await getDocument({data:new Uint8Array(bytes)}).promise;
    for(let i=1;i<=parsed.numPages;i++){
      const page=await parsed.getPage(i),viewport=page.getViewport({scale:1}),items=(await page.getTextContent()).items;
      assert.equal(viewport.width>viewport.height,true);
      for(const item of items.filter(i=>i.str.trim())){
        const x=item.transform[4],y=item.transform[5];
        assert.ok(x>=24&&x+item.width<=viewport.width-23,`page ${i} text within horizontal margins: ${item.str}`);
        assert.ok(y>=20&&y<=viewport.height-20,`page ${i} text within vertical margins: ${item.str}`);
        if(y<48)assert.match(item.str,/LENOG|Executive dashboard|Performance analytics|Page \d+ of \d+|^\s*$/,'only footers occupy reserved footer region');
      }
    }
    await parsed.destroy();
  }
});

const executablePath=process.env.TEST_CHROMIUM_PATH||spawnSync('which',['chromium'],{encoding:'utf8'}).stdout.trim();
test('Export PDF opens functional report preview; indicator/legend/period controls, snapshot download, themes/mobile and closure preserve the dashboard', {timeout:120000,skip:!executablePath},async t=>{
  const app=await capaV2App(t);populate(app,120);const before=snapshot(app);
  const browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
  const context=await browser.newContext({acceptDownloads:true,viewport:{width:1440,height:1000}});await context.addCookies([{name:'connect.sid',value:app.users.owner.cookie.slice('connect.sid='.length),url:app.origin}]);
  const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(app.origin+'/?login=admin&view=dashboard');await page.locator('#ticket-performance svg').waitFor();
  const search=page.waitForResponse(r=>r.url().includes('/api/dashboard?')&&r.url().includes('register_q=Report'));
  await page.locator('#log-search').fill('Report');await search;
  await page.locator('#completion-month').selectOption('2');
  const dashboard={kpis:await page.locator('#kpis').innerText(),status:await page.locator('#ticket-status-chart').innerText(),category:await page.locator('#ticket-category-chart').innerText(),month:await page.locator('#completion-month').inputValue(),year:await page.locator('#completion-year').inputValue()};
  let navigations=0,downloads=0;page.on('framenavigated',()=>navigations++);page.on('download',()=>downloads++);
  const button=page.locator('#dashboard-view .dashboard-export');await button.click();
  const preview=page.locator('#ticket-report-preview');await preview.locator('#report-download:not(:disabled)').waitFor();
  assert.equal(await preview.isVisible(),true);assert.equal(downloads,0);assert.equal(await preview.locator('#report-kpis .kpi').count(),6);
  assert.ok((await preview.locator('#report-month').boundingBox()).height<=40);
  assert.equal(await preview.locator('#report-kpis .kpi-value').first().innerText(),'30');assert.equal(await preview.locator('.report-donut').count(),2);assert.equal(await preview.locator('.report-bars').count(),2);
  await preview.locator('#report-group').selectOption('monthly');await preview.locator('#report-download:not(:disabled)').waitFor();
  let indicatorRequests=0;const counter=r=>{if(r.url().includes('/report-preview'))indicatorRequests++;};page.on('request',counter);
  for(const key of ['volume','resolution','overdue','backlog','sla']){await preview.locator('#report-indicator').selectOption(key);assert.equal(await preview.locator('#report-performance svg').count(),1);assert.doesNotMatch(await preview.locator('#report-performance').innerHTML(),/NaN|Infinity/);}
  assert.equal(indicatorRequests,0);page.off('request',counter);
  await preview.locator('#report-performance circle').first().focus();assert.equal(await preview.locator('#report-tooltip').isVisible(),true);await page.keyboard.press('Escape');assert.equal(await preview.isVisible(),true);
  const legend=preview.locator('.report-distribution').first().locator('.report-legend-button').first();await legend.click();assert.equal(await legend.getAttribute('aria-pressed'),'true');assert.ok(await preview.locator('.report-series-muted').count()>0);
  await preview.locator('#report-register-next').click();assert.match(await preview.locator('#report-register-page').innerText(),/Page 2 of 2/);
  await preview.locator('#report-refresh').click();await preview.locator('#report-download:not(:disabled)').waitFor();
  const generated=await preview.locator('.report-brand').innerText();
  const filePromise=page.waitForEvent('download');await preview.locator('#report-download').click();const file=await filePromise;
  const bytes=readFileSync(await file.path()),text=extract(bytes,'Browser-Selected-SLA.pdf');assert.match(text,/SLA Compliance Rate/);assert.match(text,/30 matching records/);assert.match(text,/Report fixture 117/);assert.match(text,/2026/);assert.ok(text.includes(generated.match(/Generated: (.+?) Asia/)[1]));
  await preview.locator('#report-department').selectOption('Operations');await preview.locator('#report-download:not(:disabled)').waitFor();
  assert.equal(await preview.locator('#report-kpis .kpi-value').first().innerText(),'0');assert.match(await preview.locator('#report-register-rows').innerText(),/No records/);
  await preview.locator('#report-department').selectOption('HR');await preview.locator('#report-download:not(:disabled)').waitFor();
  assert.equal(await preview.locator('#report-kpis .kpi-value').first().innerText(),'30');
  await preview.locator('#report-month').selectOption('11');await preview.locator('#report-download:not(:disabled)').waitFor();
  assert.equal(await preview.locator('#report-kpis .kpi-value').first().innerText(),'0');assert.doesNotMatch(await preview.innerHTML(),/NaN|Infinity/);
  await preview.locator('#report-month').selectOption('2');await preview.locator('#report-download:not(:disabled)').waitFor();
  for(const theme of ['light','dark']){
    if(await page.locator('html').getAttribute('data-theme')!==theme)await preview.evaluate((_,theme)=>document.documentElement.setAttribute('data-theme',theme),theme);
    for(const width of [1440,900,390,320]){
      await page.setViewportSize({width,height:1000});
      assert.equal(await preview.evaluate(el=>el.scrollWidth<=el.clientWidth),true,`${theme}/${width} dialog fits`);
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
      if(width===1440||width===320){await preview.evaluate(el=>el.scrollTop=0);await page.screenshot({path:new URL(`preview-${theme}-${width}.png`,artifacts).pathname});}
    }
  }
  await preview.locator('#report-close').click();assert.equal(await preview.isVisible(),false);
  assert.equal(await page.locator('#kpis').innerText(),dashboard.kpis);assert.equal(await page.locator('#ticket-status-chart').innerText(),dashboard.status);assert.equal(await page.locator('#ticket-category-chart').innerText(),dashboard.category);
  assert.equal(await page.locator('#completion-month').inputValue(),dashboard.month);assert.equal(await page.locator('#completion-year').inputValue(),dashboard.year);assert.equal(await page.locator('#log-search').inputValue(),'Report');
  assert.equal(navigations,0);assert.deepEqual(errors,[]);assert.equal(snapshot(app),before);
});

test('preview loading/error/retry, stale filters, snapshot conflict, download failure and closing during load remain recoverable', {timeout:90000,skip:!executablePath},async t=>{
  const app=await capaV2App(t);populate(app,8);
  const browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
  const context=await browser.newContext({acceptDownloads:true});await context.addCookies([{name:'connect.sid',value:app.users.owner.cookie.slice('connect.sid='.length),url:app.origin}]);
  const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(app.origin+'/?login=admin&view=dashboard');await page.locator('#ticket-performance svg').waitFor();
  let fail=true,release;const gate=new Promise(resolve=>release=resolve);
  await page.route('**/api/dashboard/report-preview?*',async route=>{
    if(fail){await gate;return route.fulfill({status:503,json:{error:'Preview test failure'}});}
    const response=await route.fetch();if(new URL(route.request().url()).searchParams.get('month')==='1')await new Promise(resolve=>setTimeout(resolve,400));
    await route.fulfill({response});
  });
  await page.locator('#dashboard-view .dashboard-export').click();
  const dialog=page.locator('#ticket-report-preview');assert.equal(await dialog.isVisible(),true);assert.match(await dialog.locator('#report-status').innerText(),/Loading/);assert.equal(await dialog.locator('#report-download').isDisabled(),true);
  release();await dialog.locator('#report-error:not([hidden])').waitFor();assert.match(await dialog.locator('#report-error').innerText(),/Preview test failure/);
  fail=false;await dialog.locator('#report-refresh').click();await dialog.locator('#report-download:not(:disabled)').waitFor();
  await dialog.locator('#report-group').selectOption('weekly');await dialog.locator('#report-download:not(:disabled)').waitFor();
  await dialog.locator('#report-month').selectOption('1');await dialog.locator('#report-month').selectOption('2');
  await dialog.locator('#report-download:not(:disabled)').waitFor();await page.waitForTimeout(600);
  assert.match(await dialog.locator('.report-brand').innerText(),/February 2026/);
  const yearly=page.waitForResponse(r=>r.url().includes('/report-preview?')&&r.url().includes('group=yearly'));
  await dialog.locator('#report-group').selectOption('yearly');await yearly;await dialog.locator('#report-download:not(:disabled)').waitFor();assert.match(await dialog.locator('.report-brand').innerText(),/February 2026/);
  let releasePdf;const pdfGate=new Promise(resolve=>releasePdf=resolve);
  await page.route('**/api/dashboard/summary.pdf?*',async route=>{await pdfGate;await route.fulfill({status:503,json:{error:'PDF test failure'}});});
  await dialog.locator('#report-download').click();assert.equal(await dialog.getByRole('button',{name:'Generating PDF…'}).isDisabled(),true);releasePdf();
  await dialog.locator('#report-error:not([hidden])').waitFor();assert.match(await dialog.locator('#report-error').innerText(),/PDF test failure/);assert.equal(await dialog.locator('#report-download').isEnabled(),true);
  await page.unroute('**/api/dashboard/summary.pdf?*');const file=page.waitForEvent('download');await dialog.locator('#report-download').click();await file;await dialog.locator('#report-download:not(:disabled)').waitFor();
  app.db.prepare("UPDATE tickets SET title='Report changed during preview' WHERE id=(SELECT MIN(id) FROM tickets WHERE created_at LIKE '2026-02%')").run();
  await dialog.locator('#report-download').click();await dialog.locator('#report-error:not([hidden])').waitFor();assert.match(await dialog.locator('#report-error').innerText(),/changed since the preview/);assert.equal(await dialog.locator('#report-download').isDisabled(),true);
  await dialog.locator('#report-refresh').click();await dialog.locator('#report-download:not(:disabled)').waitFor();
  await page.route('**/api/dashboard/summary.pdf?*',route=>route.fulfill({status:401,json:{error:'Fixture expired session'}}));
  await dialog.locator('#report-download').click();await dialog.locator('#report-error:not([hidden])').waitFor();assert.match(await dialog.locator('#report-error').innerText(),/Close Preview to continue signing in/);assert.equal(await dialog.locator('#report-content').isVisible(),false);
  await page.unroute('**/api/dashboard/summary.pdf?*');await dialog.locator('#report-refresh').click();await dialog.locator('#report-download:not(:disabled)').waitFor();
  await dialog.locator('#report-month').selectOption('1');await dialog.locator('#report-close').click();await page.waitForTimeout(600);assert.equal(await dialog.isVisible(),false);assert.equal(await dialog.locator('#report-content').innerHTML(),'');
  assert.deepEqual(errors,[]);
});

test('PostgreSQL report uses selected-month scope and existing SLA definitions with a verifiable downloadable snapshot', {timeout:60000,skip:spawnSync('initdb',['--version']).status!==0},async t=>{
  const {mkdtempSync,rmSync}=await import('node:fs'),{tmpdir}=await import('node:os'),{join}=await import('node:path');
  const {default:pg}=await import('pg'),{freePort}=await import('./mockLenog.js'),{isolatedTestEnvironment}=await import('./isolatedEnvironment.js'),{postgresSql}=await import('../src/postgresSql.js');
  const root=mkdtempSync(join(tmpdir(),'report-pg-')),data=join(root,'data'),port=await freePort();let pool,running=false;
  const command=(cmd,args)=>{const r=spawnSync(cmd,args,{env:isolatedTestEnvironment(),encoding:'utf8',timeout:30000});assert.equal(r.status,0,r.stderr);};
  t.after(async()=>{await pool?.end();if(running)command('pg_ctl',['-D',data,'-m','fast','-w','stop']);rmSync(root,{recursive:true,force:true});});
  command('initdb',['-D',data,'--auth=trust','-U','reporttest','--no-locale']);command('pg_ctl',['-D',data,'-l',join(root,'postgres.log'),'-o',`-p ${port} -h 127.0.0.1 -k ${root}`,'-w','start']);running=true;
  pool=new pg.Pool({connectionString:`postgresql://reporttest@127.0.0.1:${port}/postgres`});
  await pool.query(readFileSync(new URL('../schema/postgres.sql',import.meta.url),'utf8'));
  await pool.query(`INSERT INTO users(id,name,email,password_hash,role) VALUES(1,'Owner','owner@report.test','unused','user'),(2,'Manager','manager@report.test','unused','personnel');
    INSERT INTO tickets(id,title,description,created_by,status,priority,created_at,completed_at) VALUES
    (1,'Verified completion','Private description',1,'Done','High','2026-01-01 00:00:00','2026-01-06 00:00:00'),
    (2,'Outstanding','Private',1,'New','High','2026-01-01 00:00:00',NULL),
    (3,'Restricted','Private',2,'New','High','2026-01-01 00:00:00',NULL),
    (4,'Other month excluded','Private',1,'New','High','2026-11-01 00:00:00',NULL);
    INSERT INTO ticket_events(ticket_id,action,from_status,to_status,actor_id,created_at) VALUES(1,'complete','In Progress','Done',2,'2026-01-06 00:00:00');`);
  const db={kind:'postgres',prepare:sql=>({all:async(...params)=>(await pool.query(postgresSql(sql),params)).rows,get:async(...params)=>(await pool.query(postgresSql(sql),params)).rows[0]})};
  const before=JSON.stringify((await pool.query('SELECT * FROM tickets ORDER BY id')).rows),at=Date.parse('2026-05-15T00:00:00Z');
  const owner={id:1,role:'user'},model=await ticketReportPreview(db,owner,{group:'monthly',year:'2026',month:'1'},'postgres-session',at);
  assert.equal(model.totals.total,2);assert.equal(model.totals.overdue,1);assert.equal(model.totals.completed,1);assert.equal(model.sla.compliance,100);assert.equal(model.sla.average_verified_days,5);assert.equal(model.register.length,2);
  assert.doesNotMatch(JSON.stringify(model),/Restricted|Private description/);
  const pdf=await ticketSummaryPdf(db,owner,{snapshot:model.snapshot,indicator:'volume'},'postgres-session',at+1000);assert.ok((await PDFDocument.load(pdf)).getPageCount()>=2);
  assert.equal(JSON.stringify((await pool.query('SELECT * FROM tickets ORDER BY id')).rows),before);
  const manager=await ticketReportPreview(db,{id:2,role:'personnel'},{year:'2026',month:'1'},'manager',at);assert.equal(manager.totals.total,3);
  await pool.query("UPDATE users SET status='rejected' WHERE id=1");await assert.rejects(ticketSummaryPdf(db,owner,{snapshot:model.snapshot},'postgres-session',at),{status:403});
});
