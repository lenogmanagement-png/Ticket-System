import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { nativeCapaApp, capaFields } from './nativeCapaFixture.js';
const executablePath = process.env.TEST_CHROMIUM_PATH || spawnSync('which',['chromium'],{encoding:'utf8'}).stdout.trim();

test('native CAPA browser: reused register, create/edit, action tracking, review, dashboard and persistent drafts without reloads',
 {timeout:90000,skip:executablePath?false:'Chromium required'},async t=>{
  const app=await nativeCapaApp(t);
  const browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
  const actors={};const errors=[];
  for(const name of ['owner','manager','reviewer']) {
    const context=await browser.newContext(); const cookie=app.users[name].cookie;
    await context.addCookies([{name:'connect.sid',value:cookie.slice('connect.sid='.length),url:app.origin}]);
    const page=await context.newPage();page.on('pageerror',error=>errors.push(error.message));
    await page.goto(app.origin+'/?login=admin&view=capa-register');await page.locator('[data-state="empty"]').waitFor();
    actors[name]={page,context};
  }
  const page=actors.owner.page;
  let navigations=0;
  page.on('request',request=>{if(request.isNavigationRequest()&&request.frame()===page.mainFrame())navigations++;});
  await page.locator('[data-view="capa-submit"]').click();
  const create=page.locator('[data-capa-draft="create"]');await create.waitFor();
  for(const [field,value] of Object.entries(capaFields)) {
    if (field === 'capaType') await create.locator(`[name="${field}"]`).selectOption(value);
    else await create.locator(`[name="${field}"]`).fill(value);
  }
  await page.evaluate(()=>refreshCurrentView());
  assert.equal(await create.locator('[name="title"]').inputValue(),capaFields.title);
  await page.locator('[data-view="capa-register"]').click();await page.locator('[data-state="empty"]').waitFor();
  await page.locator('[data-view="capa-submit"]').click();await create.waitFor();
  assert.equal(await create.locator('[name="title"]').inputValue(),capaFields.title,'navigation preserves unsaved CAPA');
  await create.getByRole('button',{name:'Save',exact:true}).click();
  await page.locator('.capa-report').waitFor();
  assert.equal((await page.locator('#information-view').innerText()).includes('OPS'),false,'native records have no OPS dependency labels');
  assert.equal(await page.locator('.capa-report').innerText().then(text=>text.includes('CAPA-000001')),true);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM capa_records').get().n,1);
  let releasePoll, reachedPoll;
  const gate=new Promise(resolve=>{releasePoll=resolve;});
  const reached=new Promise(resolve=>{reachedPoll=resolve;});
  await page.route('**/api/capa/reports/*',async route=>{
    if(route.request().method()==='GET'){reachedPoll();await gate;}
    await route.continue();
  });
  const pendingPoll=page.evaluate(()=>CapaViews.refresh());
  await reached;
  await page.getByRole('button',{name:'Edit CAPA',exact:true}).click();
  const edit=page.locator('[data-capa-draft="edit"]');await edit.locator('[name="title"]').fill('Edited in native UI');
  await page.evaluate(()=>window.nativeDraftNode=document.querySelector('[data-capa-draft="edit"]'));
  releasePoll();await pendingPoll;
  assert.equal(await page.evaluate(()=>window.nativeDraftNode===document.querySelector('[data-capa-draft="edit"]')),true,'typing during an in-flight poll preserves the editor DOM');
  await page.unroute('**/api/capa/reports/*');
  await page.getByRole('button',{name:'Back to CAPA Register',exact:true}).click();
  await page.getByRole('button',{name:'View report',exact:true}).waitFor();
  await page.locator('[data-view="capa-submit"]').click();
  await edit.waitFor();
  assert.equal(await edit.locator('[name="title"]').inputValue(),'Edited in native UI','returning to a record restores its own draft');
  // Genuine expiry blocks API writes while keeping the current editor and draft.
  await page.route('**/api/auth/me',route=>route.fulfill({status:401,json:{error:'Not authenticated.',loginUrl:'/api/auth/lenog/login'}}));
  await page.evaluate(()=>refreshSessionRole());await page.locator('.session-notice:not(.hidden)').waitFor();
  assert.equal(await edit.locator('[name="title"]').inputValue(),'Edited in native UI');
  await edit.getByRole('button',{name:'Save',exact:true}).click();
  assert.equal(app.db.prepare('SELECT title FROM capa_records').get().title,capaFields.title);
  await page.unroute('**/api/auth/me');await page.evaluate(()=>refreshSessionRole());
  await edit.getByRole('button',{name:'Save',exact:true}).click();
  await page.getByRole('heading',{name:'Edited in native UI',exact:true}).waitFor();
  const manager=actors.manager.page;
  await manager.getByRole('button',{name:'Refresh CAPA',exact:true}).click();await manager.getByRole('button',{name:'View report',exact:true}).click();
  await manager.getByRole('button',{name:'Assign action',exact:true}).click();
  const assign=manager.locator('[data-capa-draft="assign"]');await assign.locator('[name="description"]').fill('Update inspection checklist');
  await assign.locator('[name="assignedTo"]').selectOption(String(app.users.owner.id));
  await assign.locator('[name="dueDate"]').fill('2026-11-10');await assign.getByRole('button',{name:'Save',exact:true}).click();
  await manager.locator('.native-capa-action').waitFor();
  await page.locator('[data-view="capa-actions"]').click();await page.getByRole('button',{name:'View report',exact:true}).click();
  await page.getByRole('button',{name:'Update progress',exact:true}).click();
  const progress=page.locator('[data-capa-draft^="action-"]');await progress.locator('[name="status"]').selectOption('Completed');
  await progress.locator('[name="progress"]').fill('100');await progress.locator('[name="note"]').fill('Checklist implemented and checked');
  await progress.getByRole('button',{name:'Save',exact:true}).click();await page.getByRole('button',{name:'Submit for review',exact:true}).waitFor();
  const comment=page.locator('[data-capa-draft="comment"]');await comment.locator('[name="body"]').fill('Ready for independent review');
  await comment.getByRole('button',{name:'Save',exact:true}).click();await page.getByText(/owner.*Ready for independent review/).waitFor();
  await page.getByRole('button',{name:'Submit for review',exact:true}).click();
  await page.locator('[data-capa-draft="workflow-submitReview"]').getByRole('button',{name:'Save',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('.capa-report')?.textContent.includes('Pending Review'));
  const reviewer=actors.reviewer.page;
  await reviewer.getByRole('button',{name:'Refresh CAPA',exact:true}).click();await reviewer.getByRole('button',{name:'View report',exact:true}).click();
  await reviewer.getByRole('button',{name:'Approve CAPA',exact:true}).click();
  await reviewer.locator('[data-capa-draft="workflow-approve"]').getByRole('button',{name:'Save',exact:true}).click();
  await reviewer.getByRole('button',{name:'Close CAPA',exact:true}).click();
  await reviewer.locator('[data-capa-draft="workflow-close"]').getByRole('button',{name:'Save',exact:true}).click();
  await reviewer.getByRole('button',{name:'Reopen CAPA',exact:true}).waitFor();
  await page.locator('[data-view="capa-dashboard"]').click();await page.locator('.kpi-value').first().waitFor();
  assert.deepEqual(await page.locator('#information-view .kpi').evaluateAll(items => Object.fromEntries(items.map(item => [item.querySelector('.kpi-label').textContent, item.querySelector('.kpi-value').textContent]))), { 'Total CAPA':'1', Open:'0', 'In Progress':'0', 'Pending Review':'0', Approved:'0', Closed:'1' });
  await app.stop();await app.startNative();await page.getByRole('button',{name:'Refresh CAPA',exact:true}).click();
  assert.equal(app.db.prepare('SELECT status FROM capa_records').get().status,'Closed');
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM capa_comments').get().n,1);
  assert.ok(app.db.prepare('SELECT count(*) AS n FROM capa_events').get().n>=8);
  assert.equal(app.db.prepare('SELECT count(*) AS n FROM tickets').get().n,0,'CAPA never duplicates Ticketing records');
  await page.setViewportSize({width:390,height:844});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,'native dashboard preserves the responsive layout');
  assert.equal(navigations,0);assert.deepEqual(errors,[]);
});
