import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { spawnSync } from 'node:child_process';
import { capaV2App,fields } from './capaV2Fixture.js';
const executablePath=process.env.CHROMIUM_PATH || spawnSync('which',['chromium'],{encoding:'utf8'}).stdout.trim();
test('V2 restores dynamic filters on repeated register and action navigation without runtime errors',
  {timeout:60000,skip:!executablePath}, async t=>{
  const app=await capaV2App(t),errors=[];
  const browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
  const context=await browser.newContext();
  await context.addCookies([{name:'connect.sid',value:app.users.admin.cookie.slice('connect.sid='.length),url:app.origin}]);
  const page=await context.newPage();page.on('pageerror',error=>errors.push(error.message));
  await page.goto(app.origin+'/?login=admin&view=capa-register');
  const panel=page.locator('#information-view');
  for(const view of ['capa-register','capa-actions']) {
    if(view==='capa-actions') await page.locator(`[data-view="${view}"]`).click();
    await panel.locator('[data-state="empty"]').waitFor();
    await panel.locator('[name="dataSet"]').selectOption('test');
    await panel.locator('[name="status"]').selectOption('Draft');
    await panel.locator('[name="q"]').fill('Unapplied V2 search');
    for(let visit=0;visit<2;visit++) {
      await page.locator('[data-view="capa-dashboard"]').click();
      await panel.locator('.capa-kpis').waitFor();
      await page.locator(`[data-view="${view}"]`).click();
      await panel.locator('[data-state="empty"]').waitFor();
      assert.equal(await panel.locator('[name="dataSet"]').inputValue(),'test');
      assert.equal(await panel.locator('[name="status"]').inputValue(),'Draft');
      assert.equal(await panel.locator('[name="q"]').inputValue(),'Unapplied V2 search');
    }
    const response=page.waitForResponse(r=>r.url().includes('/api/capa/reports?')&&r.request().method()==='GET');
    await panel.getByRole('button',{name:'Apply filters',exact:true}).click();
    const url=new URL((await response).url());
    assert.equal(url.searchParams.get('dataSet'),'test');
    assert.equal(url.searchParams.get('status'),'Draft');
    assert.equal(url.searchParams.get('q'),'Unapplied V2 search');
    await panel.locator('[data-state="empty"]').waitFor();
  }
  assert.deepEqual(errors,[]);
});
test('V2 browser submits, saves, lists, opens details, handles draft and action evidence with V1 layout', {timeout:60000,skip:!executablePath}, async t=>{
  const app=await capaV2App(t),errors=[];
  const browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
  const context=await browser.newContext();
  await context.addCookies([{name:'connect.sid',value:app.users.owner.cookie.slice('connect.sid='.length),url:app.origin}]);
  const page=await context.newPage();page.on('pageerror',error=>errors.push(error.message));
  await page.goto(app.origin+'/?login=admin&view=capa-submit');
  const form=page.locator('[data-capa-draft="create"]');await form.waitFor();
  for(const [name,value] of Object.entries(fields)) {
    if(name==='capaType') await form.locator(`[name="${name}"]`).selectOption(value);
    else await form.locator(`[name="${name}"]`).fill(value);
  }
  await form.getByRole('button',{name:'Save CAPA',exact:true}).click();
  await page.locator('.capa-report').waitFor();
  assert.match(await page.locator('.capa-report').innerText(),/CAPA-V2-000001/);
  assert.equal(await page.getByRole('button',{name:'Edit CAPA',exact:true}).count(),0);
  await page.getByRole('button',{name:'Back to CAPA Register',exact:true}).click();
  await page.getByRole('button',{name:'View report',exact:true}).click();await page.locator('.capa-report').waitFor();
  await page.locator('[data-view="capa-dashboard"]').click();await page.locator('.capa-kpis').waitFor();
  assert.match(await page.locator('#information-view').innerText(),/Real CAPA records: 1/);
  await page.locator('[data-view="capa-actions"]').click();await page.getByRole('button',{name:'View report',exact:true}).click();
  assert.match(await page.locator('.native-capa-actions').innerText(),/No corrective actions assigned/);
  await page.locator('[data-view="capa-submit"]').click();
  await page.getByRole('button',{name:'Submit another CAPA',exact:true}).click();await form.waitFor();
  for(const [name,value] of Object.entries(fields)) {
    if(name==='capaType') await form.locator(`[name="${name}"]`).selectOption(value);
    else await form.locator(`[name="${name}"]`).fill(value);
  }
  await form.getByRole('checkbox').check();await form.getByRole('button',{name:'Save CAPA',exact:true}).click();
  await page.getByRole('button',{name:'Edit CAPA',exact:true}).waitFor();
  await page.locator('#information-view').getByRole('button',{name:'Submit CAPA',exact:true}).click();
  await page.locator('[data-capa-draft="workflow-submit"]').getByRole('button',{name:'Save',exact:true}).click();
  await page.waitForFunction(()=>!document.querySelector('[data-capa-draft="workflow-submit"]'));
  assert.equal(app.db.prepare("SELECT count(*) AS n FROM capa_v2_records WHERE status='Open'").get().n,2);
  const adminContext=await browser.newContext();
  await adminContext.addCookies([{name:'connect.sid',value:app.users.admin.cookie.slice('connect.sid='.length),url:app.origin}]);
  const admin=await adminContext.newPage();admin.on('pageerror',error=>errors.push(error.message));
  await admin.goto(app.origin+'/?login=admin&view=capa-register');
  await admin.getByRole('button',{name:'View report',exact:true}).first().click();
  await admin.getByRole('button',{name:'Assign action',exact:true}).click();
  const assignment=admin.locator('[data-capa-draft="assign"]');
  await assignment.locator('[name="description"]').fill('Verify checklist and provide evidence');
  await assignment.locator('[name="assignedTo"]').selectOption(String(app.users.owner.id));
  await assignment.locator('[name="dueDate"]').fill(fields.dueDate);
  await assignment.getByRole('button',{name:'Save',exact:true}).click();
  await admin.locator('.native-capa-action').waitFor();
  await page.getByRole('button',{name:'Refresh CAPA',exact:true}).click();
  await page.getByRole('button',{name:'Update progress',exact:true}).click();
  const progress=page.locator('[data-capa-draft^="action-"]');
  await progress.locator('[name="status"]').selectOption('Completed');
  await progress.locator('[name="progress"]').fill('100');
  await progress.locator('[name="note"]').fill('Checklist verified and retained');
  await progress.locator('[name="evidence"]').fill('https://evidence.example/checklist');
  await progress.getByRole('button',{name:'Save',exact:true}).click();
  await page.getByRole('link',{name:'Supporting evidence',exact:true}).waitFor();
  await page.screenshot({path:'/tmp/lenog-capa-v2-details.png',fullPage:true});
  assert.equal(app.db.prepare('SELECT evidence_url FROM capa_v2_actions').get().evidence_url,'https://evidence.example/checklist');
  assert.deepEqual(errors,[]);
});
