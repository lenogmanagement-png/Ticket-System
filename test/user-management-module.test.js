import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { capaV2App } from './capaV2Fixture.js';

const executablePath=process.env.TEST_CHROMIUM_PATH||spawnSync('which',['chromium'],{encoding:'utf8'}).stdout.trim();
const records=app=>JSON.stringify(['users','tickets','ticket_events','sso_identities','capa_v2_records','capa_v2_actions'].map(t=>app.db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));
const cookie=(app,actor)=>({name:'connect.sid',value:app.users[actor].cookie.slice('connect.sid='.length),url:app.origin});
function seed(app){
  app.db.prepare("UPDATE users SET department='Operations' WHERE id=?").run(app.users.owner.id);
  const pending=app.db.prepare("INSERT INTO users(name,email,password_hash,role,status,department) VALUES('Pending Employee','pending@phase1.test','unchanged-test-hash','user','pending','HR')").run().lastInsertRowid;
  const rejected=app.db.prepare("INSERT INTO users(name,email,password_hash,role,status) VALUES('Rejected Employee','rejected@phase1.test','unchanged-test-hash','user','rejected')").run().lastInsertRowid;
  app.db.prepare("INSERT INTO tickets(title,description,created_by,assigned_to,status) VALUES('Preserved ownership','Original',?,?,'Acknowledged')").run(app.users.owner.id,app.users.admin.id);
  const capa=app.db.prepare("INSERT INTO capa_v2_records(capa_no,title,description,capa_type,department,date_issued,due_date,status,created_by) VALUES('001','Preserved CAPA','Original','Corrective','Operations','2026-01-01','2026-02-01','Open',?)").run(app.users.owner.id).lastInsertRowid;
  app.db.prepare("INSERT INTO capa_v2_actions(capa_id,description,assigned_to,due_date,status,progress,proposal_state) VALUES(?,'Preserved action',?,'2026-02-01','In Progress',0,'Assigned')").run(capa,app.users.owner.id);
  return {pending,rejected};
}

test('Admin module follows UAUC, reuses the same users/bookmark/actions, filters locally and preserves all records and assignments', {timeout:90000,skip:!executablePath},async t=>{
  const app=await capaV2App(t);seed(app);const before=records(app),expected=app.db.prepare('SELECT id FROM users WHERE deleted_at IS NULL ORDER BY id').all().map(r=>r.id);
  const browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:1440,height:1000}});await context.addCookies([cookie(app,'admin')]);
  const page=await context.newPage(),errors=[],writes=[];page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>{if(['POST','PATCH','PUT','DELETE'].includes(r.method())&&!r.url().endsWith('/api/auth/activity'))writes.push(r.url());});
  await page.goto(app.origin+'/?login=admin&view=users');await page.locator('#users .user-row').first().waitFor();
  assert.deepEqual(await page.locator('#nav .module-group').evaluateAll(groups=>groups.map(g=>g.dataset.module)),['ticketing','capa','uauc','user-management']);
  assert.equal(await page.locator('[data-module="ticketing"] [data-view="users"]').count(),0);
  const group=page.locator('[data-module="user-management"]');assert.equal(await group.locator('[data-view="users"]').count(),1);assert.equal(await group.evaluate(g=>g.open),true);
  assert.equal(await group.locator('[data-view="users"]').getAttribute('aria-current'),'page');assert.equal(await group.locator('summary').evaluate(el=>el.classList.contains('has-active')),true);
  assert.equal(await page.locator('#user-management-title').innerText(),'USER MANAGEMENT');assert.match(await page.locator('#users-view').innerText(),/Centralized administration for Ticketing, CAPA and UAUC Management\./);
  assert.deepEqual(await page.locator('#users-view .user-row').evaluateAll(rows=>rows.map(r=>Number(r.dataset.userId)).sort((a,b)=>a-b)),expected);
  const owner=page.locator(`[data-user-id="${app.users.owner.id}"]`);assert.match(await owner.innerText(),/owner@v2.test/);assert.match(await owner.innerText(),/Department: Operations/);assert.match(await owner.innerText(),/System Role: User/);assert.match(await owner.innerText(),/Account Status: active/);
  let calls=0,navigations=0;page.on('request',request=>{if(request.isNavigationRequest()&&request.frame()===page.mainFrame())navigations++;});const counter=r=>{if(r.url().endsWith('/api/users'))calls++;};page.on('request',counter);
  await page.locator('#user-directory-search').fill('OPERATIONS');assert.equal(await page.locator('#users-view .user-row').count(),1);assert.equal(await page.locator('#pending-badge').innerText(),'1');
  await page.locator('#user-directory-search').fill('');await page.locator('#user-directory-role').selectOption('admin');assert.equal(await page.locator('#users-view .user-row').count(),2);assert.equal(calls,0);page.off('request',counter);
  await page.locator('#user-directory-role').selectOption('');
  await group.locator('summary').focus();await page.keyboard.press('Enter');assert.equal(await group.evaluate(g=>g.open),false);await page.keyboard.press('Enter');assert.equal(await group.evaluate(g=>g.open),true);
  await page.locator('[data-view="main"]').click();assert.equal(await page.locator('#information-view .module-overview').count(),4);await page.locator('#information-view').getByRole('button',{name:'Manage Users',exact:true}).click();await page.locator('#users .user-row').first().waitFor();
  assert.equal(new URL(page.url()).searchParams.get('view'),'users');
  await page.evaluate(()=>showView('dashboard'));await page.locator('#kpis .kpi').first().waitFor();
  await page.evaluate(()=>showView('capa-register'));await page.locator('.capa-table tbody tr').first().waitFor();assert.equal(await page.locator('.capa-table tbody tr').count(),1);
  await page.evaluate(()=>showView('capa-actions'));await page.locator('.capa-table tbody tr').first().waitFor();assert.equal(await page.locator('.capa-table tbody tr').count(),1);
  await page.evaluate(()=>showView('uauc-dashboard'));await page.locator('#information-view:not(.hidden)').waitFor();assert.equal(await page.locator('#page-heading').innerText(),'UAUC Dashboard');
  await page.evaluate(()=>showView('users'));await page.locator('#users .user-row').first().waitFor();
  mkdirSync('generated-artifacts/user-management',{recursive:true});
  for(const theme of ['light','dark']){
    if(await page.locator('html').getAttribute('data-theme')!==theme)await page.locator('#theme-toggle').click();
    for(const width of [1440,900,390,320]){
      await page.setViewportSize({width,height:1000});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,`${theme}/${width}`);
      if(width<=390)assert.ok((await page.locator('#users .user-info').first().boundingBox()).width>=180,'account details remain readable on mobile');
      if(width===1440||width===320)await page.screenshot({path:`generated-artifacts/user-management/${theme}-${width}.png`,fullPage:true});
    }
  }
  assert.equal(navigations,0);assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);assert.equal(records(app),before);
});

test('User and Management accounts cannot reach the module via bookmarks, altered registry entries or direct APIs and keep their sessions', {timeout:90000,skip:!executablePath},async t=>{
  const app=await capaV2App(t);seed(app);const before=records(app),browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
  for(const actor of ['owner','manager']){
    const context=await browser.newContext();await context.addCookies([cookie(app,actor)]);const page=await context.newPage();
    await page.goto(app.origin+'/?login=admin&view=users');await page.locator('#dashboard-view:not(.hidden)').waitFor();
    assert.equal(await page.locator('[data-module="user-management"]').count(),0);assert.equal(await page.locator('#users-view').isVisible(),false);assert.equal(await page.locator('#users-view .user-row').count(),0);
    await page.locator('[data-view="main"]').click();assert.equal(await page.locator('#information-view .module-overview').count(),3);assert.doesNotMatch(await page.locator('#information-view').innerText(),/User Management/);
    await page.evaluate(()=>{const module=window.LENOGModules.modules.find(m=>m.id==='user-management');module.roles=[];module.views[0].roles=[];window.LENOGModules.viewsFor=()=>[{id:'dashboard',label:'Ticket Dashboard'},{id:'users',label:'Manage Users'}];showView('users');});
    assert.equal(await page.locator('#users-view').isVisible(),false);
    assert.equal((await context.request.get(app.origin+'/api/users')).status(),403);
    for(const [path,method,data]of [[`/api/users/${app.users.outsider.id}/role`,'PATCH',{role:'admin'}],[`/api/users/${app.users.outsider.id}/status`,'PATCH',{status:'rejected'}],[`/api/users/${app.users.outsider.id}`,'DELETE',undefined]]){
      assert.equal((await context.request.fetch(app.origin+path,{method,data})).status(),403);
    }
    assert.equal((await context.request.get(app.origin+'/api/auth/me')).status(),200);assert.equal((await context.request.get(app.origin+'/api/dashboard')).status(),200);await context.close();
  }
  assert.equal((await fetch(app.origin+'/api/users')).status,401);assert.equal(records(app),before);
});

test('existing role editing, approvals, reactivation and access removal work from the relocated UI without changing IDs, credentials or assignment references', {timeout:90000,skip:!executablePath},async t=>{
  const app=await capaV2App(t),{pending,rejected}=seed(app),originalUsers=app.db.prepare('SELECT id,password_hash,portal_user_id FROM users ORDER BY id').all();
  const assignments=()=>JSON.stringify(['tickets','ticket_events','sso_identities','capa_v2_records','capa_v2_actions'].map(t=>app.db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()));const before=assignments();
  const browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());const context=await browser.newContext();await context.addCookies([cookie(app,'admin')]);const page=await context.newPage();
  await page.goto(app.origin+'/?login=admin&view=users');await page.locator('#users .user-row').first().waitFor();
  let response=page.waitForResponse(r=>r.url().endsWith(`/api/users/${app.users.owner.id}/role`)&&r.request().method()==='PATCH');await page.locator(`[data-user-id="${app.users.owner.id}"] .user-actions select`).selectOption('personnel');assert.equal((await response).status(),200);
  assert.equal(app.db.prepare('SELECT role FROM users WHERE id=?').get(app.users.owner.id).role,'personnel');
  response=page.waitForResponse(r=>r.url().endsWith(`/api/users/${pending}/status`)&&r.request().method()==='PATCH');await page.locator(`[data-user-id="${pending}"] .approve`).click();assert.equal((await response).status(),200);
  await page.locator(`#users [data-user-id="${pending}"]`).waitFor();assert.equal(app.db.prepare('SELECT status FROM users WHERE id=?').get(pending).status,'active');
  response=page.waitForResponse(r=>r.url().endsWith(`/api/users/${rejected}/status`)&&r.request().method()==='PATCH');await page.locator(`[data-user-id="${rejected}"] .approve`).click();assert.equal((await response).status(),200);await page.locator(`#users [data-user-id="${rejected}"]`).waitFor();
  assert.equal(await page.locator(`[data-user-id="${app.users.admin.id}"] .delete-user`).isDisabled(),true);
  const row=page.locator(`[data-user-id="${rejected}"]`);await row.locator('.delete-user').click();await row.locator('.delete-cancel').click();assert.equal(app.db.prepare('SELECT deleted_at FROM users WHERE id=?').get(rejected).deleted_at,null);
  await row.locator('.delete-user').click();response=page.waitForResponse(r=>r.url().endsWith(`/api/users/${rejected}`)&&r.request().method()==='DELETE');await row.locator('.delete-confirm').click();assert.equal((await response).status(),200);
  assert.ok(app.db.prepare('SELECT deleted_at FROM users WHERE id=?').get(rejected).deleted_at);assert.deepEqual(app.db.prepare('SELECT id,password_hash,portal_user_id FROM users ORDER BY id').all(),originalUsers);assert.equal(assignments(),before);
  assert.equal((await context.request.get(app.origin+'/api/auth/me')).status(),200);
  response=page.waitForResponse(r=>r.url().endsWith(`/api/users/${app.users.admin.id}/role`)&&r.request().method()==='PATCH');
  await page.locator(`[data-user-id="${app.users.admin.id}"] .user-actions select`).selectOption('personnel');assert.equal((await response).status(),200);
  await page.locator('#dashboard-view:not(.hidden)').waitFor();assert.equal(await page.locator('[data-module="user-management"]').count(),0);assert.equal(await page.locator('#users-view .user-row').count(),0);
  assert.equal((await context.request.get(app.origin+'/api/users')).status(),403);assert.equal((await context.request.get(app.origin+'/api/auth/me')).status(),200);
});
