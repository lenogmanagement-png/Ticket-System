import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { nativeCapaApp,capaFields,requestKey } from './nativeCapaFixture.js';

const executablePath=process.env.TEST_CHROMIUM_PATH||process.env.REPLIT_PLAYWRIGHT_CHROMIUM_EXECUTABLE||spawnSync('which',['chromium'],{encoding:'utf8'}).stdout.trim();
test('current CAPA presentation fixes: status-only refresh, responsible personnel and reference confirmation',{timeout:60000},async t=>{
  assert.ok(executablePath,'Browser is required for these changed UI behaviors');
  const app=await nativeCapaApp(t);
  const browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
  const context=await browser.newContext();
  await context.addCookies([{name:'connect.sid',value:app.users.manager.cookie.slice('connect.sid='.length),url:app.origin}]);
  const page=await context.newPage();const errors=[];page.on('pageerror',error=>errors.push(error.message));
  let status='Open';
  await page.route('**/api/capa/dashboard',route=>route.fulfill({json:{counts:{total:1,open:1,closed:0},byStatus:{Open:status==='Open'?1:0,'In Progress':0,'Pending Review':status==='Pending Review'?1:0,Approved:0,Closed:0},integration:{mode:'native'}}}));
  await page.goto(app.origin+'/?login=admin&view=capa-dashboard');
  const pending=page.locator('.kpi').filter({has:page.locator('.kpi-label',{hasText:/^Pending Review$/})}).locator('.kpi-value');
  await pending.waitFor();assert.equal(await pending.innerText(),'0');
  let navigations=0;page.on('request',r=>{if(r.isNavigationRequest()&&r.frame()===page.mainFrame())navigations++;});
  status='Pending Review';await page.evaluate(()=>CapaViews.refresh());assert.equal(await pending.innerText(),'1');
  assert.equal(await page.locator('.kpi-label').filter({hasText:/^Open$/}).count(),1,'Native Open metric is not duplicated');
  await page.locator('[data-view="capa-submit"]').click();
  const create=page.locator('[data-capa-draft="create"]');await create.waitFor();
  for(const [field,value]of Object.entries(capaFields)) {
    if(field==='capaType')await create.locator(`[name="${field}"]`).selectOption(value);
    else await create.locator(`[name="${field}"]`).fill(value);
  }
  await create.getByRole('button',{name:'Save',exact:true}).click();
  await page.getByText('CAPA-000001 saved successfully.',{exact:true}).waitFor();
  const record=app.db.prepare('SELECT id,version FROM capa_records').get();
  const assignment=await app.request(`/reports/${record.id}/actions`,{actor:'manager',method:'POST',key:requestKey(),body:{description:'Focused release action',assignedTo:app.users.owner.id,dueDate:'2026-11-01',version:record.version}});
  assert.equal(assignment.status,201);
  const register=(await app.request('/reports',{actor:'manager'})).body;
  assert.equal(register.data[0].responsiblePersonnel,'owner');
  await page.locator('[data-view="capa-register"]').click();
  await page.getByRole('columnheader',{name:'Responsible personnel',exact:true}).waitFor();
  const row=page.locator('tr[data-capa-id="'+record.id+'"]');await row.waitFor();
  assert.equal(await row.locator('td').nth(5).innerText(),'owner');
  assert.equal(navigations,0);assert.deepEqual(errors,[]);
});
