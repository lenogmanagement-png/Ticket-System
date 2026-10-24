import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { capaV2App } from './capaV2Fixture.js';
import { chromium } from 'playwright-core';

const executablePath = process.env.TEST_CHROMIUM_PATH || spawnSync('which',['chromium'],{encoding:'utf8'}).stdout.trim();
async function browserPage(t,app,view='dashboard') {
  const browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:1440,height:900}});
  await context.addCookies([{name:'connect.sid',value:app.users.owner.cookie.slice('connect.sid='.length),url:app.origin}]);
  const page=await context.newPage();await page.goto(app.origin+`/?login=admin&view=${view}`);
  await page.locator('#app-view:not(.hidden)').waitFor();return{context,page};
}
const records=app=>JSON.stringify(['tickets','ticket_events','capa_v2_records','capa_v2_actions'].map(table=>app.db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()));

test('accelerated 40-minute dashboard monitoring and 2-hour hidden interval keep DOM, filters, focus, scroll and drafts without navigation', {timeout:90000,skip:!executablePath},async t=>{
  const app=await capaV2App(t);
  app.db.prepare('INSERT INTO tickets(title,description,created_by,priority,created_at) VALUES(?,?,?,?,?)').run('Monitor fixture','Saved fixture',app.users.owner.id,'High',new Date(Date.now()-4.5*86400000).toISOString());
  const before=records(app),{page,context}=await browserPage(t,app),errors=[],unexpected=[];let documents=0;
  page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>{if(r.isNavigationRequest()&&r.frame()===page.mainFrame())documents++;});
  page.on('response',r=>{if(r.status()>=400&&!r.url().endsWith('favicon.ico'))unexpected.push(r.status());});
  await page.locator('#weekly-chart svg').waitFor();await page.locator('.urgent-ticket-link').waitFor();
  await page.evaluate(()=>showView('submit'));
  await page.locator('#ticket-form [name="title"]').fill('Unsaved monitoring draft');
  await page.locator('#ticket-form [name="attachment"]').setInputFiles({name:'draft.png',mimeType:'image/png',buffer:Buffer.from('fixture')});
  await page.evaluate(()=>showView('dashboard'));await page.locator('#weekly-chart svg').waitFor();
  await page.locator('#ticket-status-toggle').click();
  const searched=page.waitForResponse(response=>response.url().includes('/api/dashboard?')&&new URL(response.url()).searchParams.get('register_q')==='Monitor');
  await page.locator('#log-search').fill('Monitor');await searched;
  await page.evaluate(()=>loadDashboard());await page.waitForTimeout(150);
  await page.evaluate(()=>{window.liveReferences={status:document.querySelector('#ticket-status-table table'),weekly:document.querySelector('#weekly-chart svg'),priority:document.querySelector('#ticket-priority-chart svg'),urgent:document.querySelector('.urgent-ticket-link'),row:document.querySelector('#completed-log tbody tr')};window.liveMarker=crypto.randomUUID();window.liveCycles=0;const original=refreshCurrentView;window.refreshCurrentView=async()=>{const result=await original();window.liveCycles++;return result;};window.scrollTo(0,300);document.querySelector('#log-search').focus({preventScroll:true});});
  const marker=await page.evaluate(()=>liveMarker),scroll=await page.evaluate(()=>scrollY);
  await page.clock.install();
  for(let i=0;i<120;i++){
    const previous=await page.evaluate(()=>liveCycles);await page.clock.fastForward(20001);await page.waitForFunction(n=>liveCycles>n,previous);
  }
  assert.deepEqual(await page.evaluate(()=>Object.fromEntries(Object.entries(liveReferences).map(([key,node])=>[key,node.isConnected]))),{status:true,weekly:true,priority:true,urgent:true,row:true},'unchanged content is never remounted');
  assert.equal(await page.evaluate(()=>document.activeElement.id),'log-search');
  assert.equal(await page.locator('#ticket-status-table').isVisible(),true);assert.equal(await page.locator('#log-search').inputValue(),'Monitor');
  assert.equal(await page.locator('#ticket-form [name="title"]').inputValue(),'Unsaved monitoring draft');
  assert.equal(await page.locator('#ticket-form [name="attachment"]').evaluate(node=>node.files[0].name),'draft.png');
  assert.equal(await page.evaluate(()=>liveMarker),marker);assert.ok(Math.abs(await page.evaluate(()=>scrollY)-scroll)<3);
  const cycles=await page.evaluate(()=>liveCycles);
  await page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,value:true});document.dispatchEvent(new Event('visibilitychange'));});
  await page.clock.fastForward(2*60*60*1000);assert.equal(await page.evaluate(()=>liveCycles),cycles,'hidden tabs do not poll');
  await page.evaluate(()=>{delete document.hidden;document.dispatchEvent(new Event('visibilitychange'));document.dispatchEvent(new Event('visibilitychange'));});
  await page.clock.runFor(200);await page.waitForFunction(n=>liveCycles>n,cycles);
  await context.setOffline(true);const offlineCycles=await page.evaluate(()=>liveCycles);await page.clock.fastForward(180000);assert.equal(await page.evaluate(()=>liveCycles),offlineCycles);
  await context.setOffline(false);await page.clock.runFor(200);await page.waitForFunction(n=>liveCycles>n,offlineCycles);
  // Manual refresh stays available, and a genuine change updates the counts.
  app.db.prepare('INSERT INTO tickets(title,description,created_by,priority) VALUES(?,?,?,?)').run('Second fixture','Saved fixture',app.users.owner.id,'Low');
  const afterInsert=records(app);await page.locator('#dash-refresh').click();await page.waitForFunction(()=>document.querySelector('#kpis .kpi-value')?.textContent==='2');
  assert.notEqual(afterInsert,before);assert.equal(records(app),afterInsert);
  assert.equal(documents,0);assert.deepEqual(errors,[]);assert.deepEqual(unexpected,[]);
  t.diagnostic('120 scheduled polling cycles: 40 simulated active minutes + 2 simulated hidden hours; zero document navigations or unexpected HTTP errors.');
});

test('temporary auth/dashboard failures preserve CAPA, UAUC and Ticketing state; concurrent refreshes coalesce', {timeout:90000,skip:!executablePath},async t=>{
  const app=await capaV2App(t);
  app.db.prepare('INSERT INTO capa_v2_records(capa_no,title,description,capa_type,department,date_issued,due_date,status,created_by) VALUES(?,?,?,?,?,?,?,?,?)').run('CAPA-V2-000001','Existing fixture','Saved fixture','Corrective','HR','2026-10-01','2026-11-01','Draft',app.users.owner.id);
  const before=records(app),{page}=await browserPage(t,app,'capa-register'),errors=[];
  page.on('pageerror',e=>errors.push(e.message));await page.locator('.capa-table').waitFor();
  await page.locator('.capa-filters [name="q"]').fill('Unapplied filter text');
  await page.evaluate(()=>window.retainedCapa=document.querySelector('.capa-table'));
  await page.route('**/api/auth/me',route=>route.fulfill({status:503,json:{error:'Temporary network outage'}}));
  assert.equal(await page.evaluate(()=>refreshCurrentView()),false);
  assert.equal(await page.evaluate(()=>retainedCapa.isConnected),true,'network failure cannot become CAPA unauthorized');
  assert.equal(await page.locator('.session-notice').isVisible(),false);
  assert.equal(await page.locator('.capa-filters [name="q"]').inputValue(),'Unapplied filter text');
  await page.unroute('**/api/auth/me');
  await page.route('**/api/capa/reports?*',route=>route.fulfill({status:503,json:{error:'Temporary CAPA outage'}}));
  await page.evaluate(()=>refreshCurrentView());assert.equal(await page.evaluate(()=>retainedCapa.isConnected),true);
  await page.unroute('**/api/capa/reports?*');
  await page.evaluate(()=>showView('uauc-submit'));await page.locator('.coming-soon').waitFor();
  await page.evaluate(()=>window.retainedUauc=document.querySelector('.coming-soon'));await page.evaluate(()=>refreshCurrentView());
  assert.equal(await page.evaluate(()=>retainedUauc.isConnected),true);
  await page.evaluate(()=>showView('dashboard'));await page.locator('#weekly-chart svg').waitFor();
  await page.evaluate(()=>window.retainedKpi=document.querySelector('#kpis .kpi'));
  let requests=0;await page.route('**/api/dashboard?*',async route=>{requests++;await new Promise(resolve=>setTimeout(resolve,75));await route.continue();});
  await page.evaluate(()=>Promise.all(Array.from({length:12},()=>refreshCurrentView())));assert.equal(requests,1);
  await page.unroute('**/api/dashboard?*');
  await page.route('**/api/dashboard?*',route=>route.fulfill({status:503,json:{error:'Temporary dashboard outage'}}));
  await page.evaluate(()=>refreshCurrentView());assert.equal(await page.evaluate(()=>retainedKpi.isConnected),true);
  assert.match(await page.locator('#dash-scope').innerText(),/Showing last loaded data/);
  assert.equal(await page.locator('.session-notice').isVisible(),false);assert.equal(records(app),before);assert.deepEqual(errors,[]);
});

test('failed session checks back off, genuine expiry pauses background requests, and offline cycles do not loop', {timeout:60000,skip:!executablePath},async t=>{
  const app=await capaV2App(t),{page}=await browserPage(t,app);await page.locator('#weekly-chart svg').waitFor();
  await page.evaluate(()=>{window.completedPolls=0;const original=refreshCurrentView;window.refreshCurrentView=async()=>{const result=await original();completedPolls++;return result;};});
  let checks=0;
  await page.route('**/api/auth/me',route=>{checks++;return route.fulfill({status:503,json:{error:'Controlled outage'}});});
  await page.clock.install();
  const tick=async ms=>{const n=await page.evaluate(()=>completedPolls);await page.clock.fastForward(ms);await page.waitForFunction(n=>completedPolls>n,n);};
  await tick(20001);assert.equal(checks,1);
  await page.clock.fastForward(39000);assert.equal(checks,1,'retry waits 40 seconds after first failure');
  await tick(1001);assert.equal(checks,2);
  await page.clock.fastForward(79000);assert.equal(checks,2,'retry waits 80 seconds after second failure');
  await tick(1001);assert.equal(checks,3);assert.equal(await page.locator('.session-notice').isVisible(),false);
  await page.unroute('**/api/auth/me');
  await page.route('**/api/auth/me',route=>{checks++;return route.fulfill({status:401,json:{error:'Controlled genuine expiry'}});});
  await page.evaluate(()=>refreshSessionRole());assert.equal(await page.locator('.session-notice').isVisible(),true);
  const expiredChecks=checks;await page.clock.fastForward(3600000);assert.equal(checks,expiredChecks,'genuine expiry does not generate repeated 401s');
  await page.unroute('**/api/auth/me');
  assert.equal(await page.evaluate(()=>refreshSessionRole()),true,'explicit authenticated recovery unpauses the same document');
  assert.equal(await page.locator('.session-notice').isVisible(),false);
});

test('late authentication options cannot navigate away from a form or overwrite user selections', {timeout:60000,skip:!executablePath},async t=>{
  const app=await capaV2App(t),browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
  const context=await browser.newContext();await context.addCookies([{name:'connect.sid',value:app.users.owner.cookie.slice('connect.sid='.length),url:app.origin}]);
  const page=await context.newPage();let release;const blocked=new Promise(resolve=>release=resolve);
  await page.route('**/api/dashboard/options',async route=>{await blocked;await route.continue();});
  await page.goto(app.origin+'/?login=admin');await page.locator('#app-view:not(.hidden)').waitFor();
  await page.evaluate(()=>showView('submit'));await page.locator('#ticket-form [name="title"]').fill('Keep the page I opened');
  await page.locator('#ticket-form [name="priority"]').selectOption('High');
  const response=page.waitForResponse(r=>r.url().endsWith('/api/dashboard/options'));release();await response;await page.waitForTimeout(150);
  assert.equal(await page.locator('#submit-view').isVisible(),true);
  assert.equal(await page.locator('#ticket-form [name="title"]').inputValue(),'Keep the page I opened');
  assert.equal(await page.locator('#ticket-form [name="priority"]').inputValue(),'High');
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM tickets').get().n,0);
});
