import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { capaV2App, fields } from './capaV2Fixture.js';
const executablePath=process.env.TEST_CHROMIUM_PATH||spawnSync('which',['chromium'],{encoding:'utf8'}).stdout.trim();
const capaSnapshot=app=>JSON.stringify(app.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'capa%' ORDER BY name").all().map(({name})=>[name,app.db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]));

test('Ticketing completion preserves CAPA dashboard/register/report/action/PDF access and all CAPA rows',async t=>{
 const app=await capaV2App(t);
 const created=await app.request('/reports',{method:'POST',body:fields});assert.equal(created.status,201);
 const report=created.body.data;
 assert.equal((await app.request(`/reports/${report.id}/actions`,{actor:'admin',method:'POST',body:{version:report.version,description:'Isolated safety action',assignedTo:app.users.assignee.id,dueDate:fields.dueDate}})).status,201);
 const before=capaSnapshot(app);
 const ticket=app.db.prepare("INSERT INTO tickets(title,description,status,created_by) VALUES('Cross-module safety ticket','Temporary fixture','In Progress',?)").run(app.users.owner.id).lastInsertRowid;
 const response=await fetch(`${app.origin}/api/tickets/${ticket}/complete`,{method:'POST',headers:{Cookie:app.users.admin.cookie,'Content-Type':'application/json'},body:JSON.stringify({note:'Verified isolated completion'})});
 assert.equal(response.status,200);assert.equal((await response.json()).ticket.status,'Done');
 assert.equal((await app.request('/dashboard')).status,200);
 assert.ok((await app.request('/reports')).body.data.some(r=>r.id===report.id));
 const details=await app.request(`/reports/${report.id}`);assert.equal(details.status,200);assert.equal(details.body.data.nativeActions.length,1);
 const pdf=await fetch(`${app.origin}/api/capa/reports/${report.id}/pdf`,{headers:{Cookie:app.users.owner.cookie}});assert.equal(pdf.status,200);assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0,5).toString(),'%PDF-');
 assert.equal((await app.request(`/reports/${report.id}`,{actor:'outsider'})).status,404);
 assert.equal((await app.request(`/reports/${report.id}`,{actor:null})).status,401);
 assert.equal(capaSnapshot(app),before,'Ticketing and module reads leave every saved CAPA table unchanged');
});

test('UAUC safety boundary: existing disconnected views do not write data; submission/retrieval service is absent, not certified', {skip:!executablePath,timeout:60000},async t=>{
 const app=await capaV2App(t),browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
 const before=capaSnapshot(app),writes=[];
 for(const actor of ['owner','admin']){
  const context=await browser.newContext();await context.addCookies([{name:'connect.sid',value:app.users[actor].cookie.slice('connect.sid='.length),url:app.origin}]);
  const page=await context.newPage();page.on('request',r=>{if(['POST','PUT','PATCH','DELETE'].includes(r.method())&&!r.url().endsWith('/api/auth/activity'))writes.push(r.url());});
  await page.goto(app.origin+'/?login=admin&view=uauc-dashboard');
  await page.locator('#information-view:not(.hidden)').waitFor();
  for(const view of ['uauc-dashboard','uauc-register','uauc-submit','uauc-actions']){
   await page.evaluate(view=>showView(view),view);await page.locator('#information-view:not(.hidden)').waitFor();
   assert.match(await page.locator('#information-view').innerText(),/Coming Soon|Not connected/);
   assert.equal(await page.locator('#information-view form, #information-view input, #information-view textarea').count(),0);
  }
  const absent=await context.request.get(app.origin+'/api/uauc/reports');assert.equal(absent.status(),404,'there is no UAUC backend in this workspace');
  const me=await context.request.get(app.origin+'/api/auth/me');assert.equal(me.status(),200);assert.equal((await me.json()).user.id,app.users[actor].id);
  await context.close();
 }
 assert.deepEqual(writes,[]);assert.equal(capaSnapshot(app),before);
 t.diagnostic('UAUC dashboard/register placeholders and session/data isolation verified. UAUC submission, record retrieval and record permissions remain UNVERIFIED: no implementation or connected service exists here.');
});
