import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { isolatedApp } from './isolatedApp.js';
import { issueFixtureSession } from './fixtureSession.js';
const executable = process.env.TEST_CHROMIUM_PATH || spawnSync('which',['chromium'],{encoding:'utf8'}).stdout.trim();

test('desktop and mobile category submission, focal workflow, administrator configuration and reassignment', { skip: !executable, timeout: 60000 }, async t => {
  const app=await isolatedApp(t);
  for(const [id,name,role] of [[1,'Routing Admin','admin'],[2,'Requester','user'],[21,'Isaac','user'],[22,'Backup','user']])
    app.db.prepare("INSERT INTO users(id,name,email,password_hash,role) VALUES(?,?,?,'unused',?)").run(id,name,id===21?'isaac@lenog.com.my':`user${id}@fixture.invalid`,role);
  app.db.prepare("UPDATE system_categories SET primary_focal_id=21,backup_focal_id=22 WHERE id='project-hub'").run();
  const cookies=Object.fromEntries([1,2,21,22].map(id=>[id,issueFixtureSession(app.db,id,app.secret)]));
  await app.start();
  const browser=await chromium.launch({executablePath:executable,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
  const errors=[];
  async function open(id,width=1440,view='submit') {
    const context=await browser.newContext({viewport:{width,height:1000}});
    await context.addCookies([{name:'connect.sid',value:cookies[id].slice('connect.sid='.length),url:app.origin}]);
    const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));
    page.on('console',message=>{if(/violates.*Content Security Policy/.test(message.text()))errors.push(message.text());});
    await page.goto(app.origin+'/?view='+view); await page.locator('#app-view:not(.hidden)').waitFor();
    return {context,page};
  }
  mkdirSync('generated-artifacts/system-routing',{recursive:true});
  const created=[];
  for(const width of [1440,390]) {
    const {context,page}=await open(2,width);
    const form=page.locator('#ticket-form');await form.locator('[name="system_category_id"] option[value="project-hub"]').waitFor({state:'attached'});
    await form.locator('[name="title"]').fill(`Synthetic viewport ${width}`);await form.locator('[name="description"]').fill('A synthetic Project Hub bug fix.');
    await form.locator('[name="department"]').selectOption('Project');await form.locator('[name="category"]').selectOption('Bug Fix');
    await form.locator('button[type="submit"]').click();
    assert.equal(await form.locator('[name="system_category_id"]').evaluate(n=>n.validity.valueMissing),true);
    await form.locator('[name="system_category_id"]').selectOption('project-hub');
    assert.equal(await page.locator('#system-focal-preview').inputValue(),'Isaac');assert.equal(await page.locator('#system-focal-preview').getAttribute('readonly'),'');
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    await page.screenshot({path:`generated-artifacts/system-routing/submission-${width}.png`,fullPage:true});
    const response=page.waitForResponse(r=>r.url()===app.origin+'/api/tickets'&&r.request().method()==='POST');
    await form.locator('button[type="submit"]').click();const result=await response;assert.equal(result.status(),201);const ticket=(await result.json()).ticket;created.push(ticket.id);assert.equal(ticket.assigned_to,21);
    await page.locator('#ticket-success:not(.hidden)').waitFor();await context.close();
  }
  const focal=await open(21,390,'assigned');
  await focal.page.locator('.ticket').filter({hasText:'Synthetic viewport 1440'}).waitFor();
  const card=focal.page.locator('.ticket').filter({hasText:'Synthetic viewport 1440'});
  await card.getByRole('button',{name:'Acknowledge',exact:true}).click();await card.getByRole('button',{name:'Mark in progress',exact:true}).click();
  await card.getByRole('button',{name:'Mark completed',exact:true}).click();await card.locator('.note-box textarea').fill('Synthetic fix verified');await card.locator('.note-confirm').click();await card.locator('.badge.Done').waitFor();
  await focal.page.goto(app.origin+'/?view=notifications');await focal.page.locator('.routing-notification').first().waitFor();
  assert.equal(await focal.page.locator('#nav [data-view="system-categories"]').count(),0);
  const admin=await open(1,1440,'system-categories');
  await admin.page.locator('#system-category-list .card').filter({hasText:'HR Management System'}).getByRole('button',{name:'Edit category',exact:true}).click();
  const edit=admin.page.locator('#system-category-editor form');await edit.locator('[name="primary_focal_id"]').selectOption('22');await edit.getByRole('button',{name:'Save category'}).click();await edit.waitFor({state:'detached'});
  await admin.page.locator('#system-category-list .card').filter({hasText:'HR Management System'}).getByText('Current routing: Backup',{exact:true}).waitFor();
  await admin.page.screenshot({path:'generated-artifacts/system-routing/admin-1440.png',fullPage:true});
  await admin.page.setViewportSize({width:390,height:1000});
  assert.equal(await admin.page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await admin.page.screenshot({path:'generated-artifacts/system-routing/admin-390.png',fullPage:true});
  await admin.page.setViewportSize({width:1440,height:1000});
  await admin.page.goto(app.origin+'/?view=tickets');
  const target=admin.page.locator('.ticket').filter({hasText:'Synthetic viewport 390'});await target.locator('.routing-reassign summary').click();
  await target.locator('[name="assigned_to"]').selectOption('22');await target.locator('[name="reason"]').fill('Synthetic administrator reassignment');
  await admin.page.evaluate(()=>loadTickets(true));
  assert.equal(await target.locator('[name="reason"]').inputValue(),'Synthetic administrator reassignment');
  await target.getByRole('button',{name:'Save assignment'}).click();await target.getByText('Assigned: Backup',{exact:true}).waitFor();
  const backup=await open(22,390,'assigned');await backup.page.locator('.ticket').filter({hasText:'Synthetic viewport 390'}).waitFor();
  assert.equal(await backup.page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await backup.page.screenshot({path:'generated-artifacts/system-routing/assigned-390.png',fullPage:true});
  // Missing primary never silently sends Project Hub to the configured backup.
  app.db.prepare("UPDATE system_categories SET primary_focal_id=NULL WHERE id='project-hub'").run();
  const triage=await open(2,390);
  const triageForm=triage.page.locator('#ticket-form');
  await triageForm.locator('[name="system_category_id"] option[value="project-hub"]').waitFor({state:'attached'});
  await triageForm.locator('[name="title"]').fill('Synthetic missing focal mapping');
  await triageForm.locator('[name="description"]').fill('Preserve in authorized triage');
  await triageForm.locator('[name="department"]').selectOption('Project');
  await triageForm.locator('[name="category"]').selectOption('Bug Fix');
  await triageForm.locator('[name="system_category_id"]').selectOption('project-hub');
  assert.match(await triage.page.locator('#system-focal-preview').inputValue(),/Admin Triage.*mapping/);
  await triageForm.locator('button[type="submit"]').click();
  await triage.page.locator('#ticket-success:not(.hidden)').waitFor();
  assert.match(await triage.page.locator('#ticket-success').textContent(),/Saved in Admin Triage.*mapping/);
  await triage.context.close();
  assert.deepEqual(errors,[]);
});
