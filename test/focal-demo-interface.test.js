import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { startFocalDemo } from '../scripts/start-focal-demo.js';

const executablePath=process.env.TEST_CHROMIUM_PATH||spawnSync('which',['chromium'],{encoding:'utf8'}).stdout.trim();
test('isolated visual demo: assign, reload, update and revoke systems without granting shared Admin', {skip:!executablePath,timeout:60000}, async t=>{
  const demo=await startFocalDemo({port:0});t.after(()=>demo.stop());
  const browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:1440,height:1000}});const page=await context.newPage();
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  const as=async role=>{await page.goto(demo.origin+'/demo');await page.getByRole('button',{name:'Continue as Demo '+role}).click();};
  const row=page.locator('[data-user-id="3"]');
  const edit=async changes=>{
    await row.locator('summary').click();
    for(const [system,value] of Object.entries(changes))await row.locator(`[data-system-id="${system}"]`).selectOption(value);
    const response=page.waitForResponse(r=>r.url().endsWith('/api/users/3/systems')&&r.request().method()==='PATCH');
    await row.getByRole('button',{name:'Save systems'}).click();assert.equal((await response).status(),200);
    await row.locator('details:not([open])').waitFor();
  };
  await as('Admin');
  await page.getByRole('status').filter({hasText:'Assign systems:'}).waitFor();
  await edit({hr:'primary','project-hub':'primary'});
  await page.reload();await row.locator('summary').filter({hasText:'Project Hub'}).waitFor();
  await row.locator('summary').click();assert.equal(await row.locator('[data-system-id="hr"]').inputValue(),'primary');
  mkdirSync('generated-artifacts/focal-interface',{recursive:true});
  await page.screenshot({path:'generated-artifacts/focal-interface/admin-desktop.png',fullPage:true});
  await page.setViewportSize({width:390,height:1000});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await page.screenshot({path:'generated-artifacts/focal-interface/admin-mobile.png',fullPage:true});
  await as('Focal');await page.locator('.ticket').filter({hasText:'DEMO hr request'}).waitFor();
  assert.equal(await page.locator('.ticket').filter({hasText:'DEMO project-hub request'}).count(),1);
  assert.equal(await page.locator('.ticket').filter({hasText:'DEMO crm request'}).count(),0);
  assert.equal(await page.locator('#nav [data-view="users"],#nav [data-view="system-categories"]').count(),0);
  for (const title of ['DEMO project-hub request','DEMO hr request']) {
    const card = page.locator('.ticket').filter({hasText:title});
    const response=page.waitForResponse(r=>r.url().endsWith('/acknowledge')&&r.request().method()==='POST');
    await card.getByRole('button',{name:'Acknowledge',exact:true}).click();
    assert.equal((await response).status(),200);
    await card.locator('.badge.Acknowledged').waitFor();
  }
  const me=await (await context.request.get(demo.origin+'/api/auth/me')).json();
  assert.equal(me.user.role,'user');assert.equal(me.user.ticketing_access.mode,'system_focal');
  assert.equal((await context.request.get(demo.origin+'/api/users')).status(),403);
  assert.equal((await context.request.patch(demo.origin+'/api/users/2/role',{data:{role:'admin'}})).status(),403);
  assert.equal((await context.request.get(demo.origin+'/api/tickets/2')).status(),403);
  await as('Admin');await edit({hr:'backup','project-hub':''});
  await as('Focal');await page.locator('.ticket').filter({hasText:'DEMO hr request'}).waitFor();
  assert.equal(await page.locator('.ticket').filter({hasText:'DEMO project-hub request'}).count(),0);
  await as('Admin');await edit({hr:''});
  await as('Focal');await page.locator('#list-title').waitFor();
  const revoked=await (await context.request.get(demo.origin+'/api/auth/me')).json();
  assert.equal(revoked.user.role,'user');assert.equal(revoked.user.ticketing_access.mode,'system_focal');
  assert.deepEqual(revoked.user.ticketing_access.system_ids,[]);
  assert.equal((await (await context.request.get(demo.origin+'/api/tickets')).json()).pagination.total,0);
  assert.equal((await context.request.get(demo.origin+'/api/users')).status(),403);
  // An old backend response must explain absent controls, not silently hide them.
  await as('Admin');
  await page.route('**/api/users',async route=>{const response=await route.fetch();const {users}=await response.json();await route.fulfill({response,json:{users}});});
  await page.reload();await page.locator('#focal-assignment-status').filter({hasText:'This server is not providing'}).waitFor();
  assert.equal(await page.locator('.focal-editor').count(),0);
  await page.unroute('**/api/users');
  for (const [setup,message] of [['schema_required','setup is incomplete'],['restricted','does not permit managing system assignments']]) {
    await page.route('**/api/users',async route=>{const response=await route.fetch();const data=await response.json();await route.fulfill({response,json:{...data,can_manage_focals:false,focal_categories:[],focal_setup:setup}});});
    await page.reload();await page.locator('#focal-assignment-status').filter({hasText:message}).waitFor();
    assert.equal(await page.locator('.focal-editor').count(),0);
    await page.unroute('**/api/users');
  }
  assert.deepEqual(errors,[]);
});
