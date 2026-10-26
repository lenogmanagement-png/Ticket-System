import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { spawnSync } from 'node:child_process';
import { capaV2App,fields,fillIsoFields,fillCapaBase,reviewCapa } from './capaV2Fixture.js';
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
      if(await page.locator('.capa-report-drawer').count())await page.getByRole('button',{name:'Back to CAPA Register',exact:true}).click();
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
  await fillCapaBase(form);
  await fillIsoFields(form);await reviewCapa(form);await form.getByRole('button',{name:'Submit CAPA',exact:true}).click();
  await page.locator('.capa-detail-reference').waitFor();
  assert.match(await page.locator('.capa-report').first().innerText(),/CAPA-001/);
  assert.equal(await page.locator('.capa-detail-reference').innerText(),'CAPA-001');
  assert.match(await page.locator('#information-view').innerText(),/CAPA-001 saved successfully/);
  assert.equal(await page.getByRole('button',{name:'Edit CAPA',exact:true}).count(),0);
  await page.getByRole('button',{name:'Back to CAPA Register',exact:true}).click();
  await page.getByRole('button',{name:'View report',exact:true}).click();await page.locator('.capa-report').first().waitFor();
  if(await page.locator('.capa-report-drawer').count())await page.getByRole('button',{name:'Back to CAPA Register',exact:true}).click();
  await page.locator('[data-view="capa-dashboard"]').click();await page.locator('.capa-kpis').waitFor();
  assert.match(await page.locator('#information-view').innerText(),/Real CAPA records: 1/);
  await page.locator('[data-view="capa-actions"]').click();await page.getByRole('button',{name:'View report',exact:true}).click();
  assert.match(await page.locator('.native-capa-actions').innerText(),/Proposed inspection control/);
  assert.match(await page.locator('.native-capa-actions').innerText(),/Proposed/);
  assert.equal(await page.getByRole('button',{name:'Update progress',exact:true}).count(),0);
  if(await page.locator('.capa-report-drawer').count())await page.getByRole('button',{name:'Back to CAPA Register',exact:true}).click();
  await page.locator('[data-view="capa-submit"]').click();
  await page.getByRole('button',{name:'Submit another CAPA',exact:true}).click();await form.waitFor();
  await fillCapaBase(form);
  await form.locator('.capa-step-navigation button').first().click();await form.locator('[name="capaNumber"]').fill('002');
  await fillIsoFields(form);await reviewCapa(form);await form.getByRole('button',{name:'Save as Draft',exact:true}).click();await form.locator('.capa-draft-status').filter({hasText:/Draft CAPA-\d+ saved/}).waitFor();await page.goto(app.origin+'/?login=admin&view=capa-register');await page.getByRole('button',{name:'View report',exact:true}).first().click();
  await page.getByRole('button',{name:'Edit CAPA',exact:true}).waitFor();
  await page.locator('.capa-report-drawer').getByRole('button',{name:'Submit CAPA',exact:true}).click();
  await page.locator('[data-capa-draft="workflow-submit"]').getByRole('button',{name:'Save',exact:true}).click();
  await page.waitForFunction(()=>!document.querySelector('[data-capa-draft="workflow-submit"]'));
  assert.equal(app.db.prepare("SELECT count(*) AS n FROM capa_v2_records WHERE status='Open'").get().n,2);
  const adminContext=await browser.newContext();
  await adminContext.addCookies([{name:'connect.sid',value:app.users.admin.cookie.slice('connect.sid='.length),url:app.origin}]);
  const admin=await adminContext.newPage();admin.on('pageerror',error=>errors.push(error.message));
  await admin.goto(app.origin+'/?login=admin&view=capa-register');
  await admin.getByRole('button',{name:'View report',exact:true}).first().click();
  await admin.getByRole('button',{name:'Confirm assignment',exact:true}).click();
  const assignment=admin.locator('[data-capa-draft^="assignment-"]');
  await assignment.locator('[name="description"]').fill('Verify checklist and provide evidence');
  await assignment.locator('[name="assignedTo"]').selectOption(String(app.users.owner.id));
  await assignment.locator('[name="dueDate"]').fill(fields.dueDate);
  await assignment.getByRole('button',{name:'Save',exact:true}).click();
  await admin.locator('.native-capa-action').waitFor();
  await page.getByRole('button',{name:'Refresh report',exact:true}).click();
  await page.getByRole('button',{name:'Update Action',exact:true}).click();
  const progress=page.locator('[data-capa-draft^="action-"]');
  await progress.locator('[name="status"]').selectOption('Completed');
  await progress.locator('[name="progress"]').fill('100');
  await progress.locator('[name="note"]').fill('Checklist verified and retained');
  await progress.locator('[name="evidence"]').fill('https://evidence.example/checklist');
  await progress.getByRole('button',{name:'Save Update',exact:true}).click();
  await page.locator('.capa-action-details summary').first().click();await page.getByRole('link',{name:'Supporting evidence',exact:true}).waitFor();
  await page.screenshot({path:'/tmp/lenog-capa-v2-details.png',fullPage:true});
  assert.equal(app.db.prepare("SELECT evidence_url FROM capa_v2_actions WHERE status='Completed'").get().evidence_url,'https://evidence.example/checklist');
  assert.deepEqual(errors,[]);
});


test('V2 existing references display consistently, retain unique TEST labels, search and open original records with 18px spacing',
 {timeout:60000,skip:!executablePath},async t=>{
  const app=await capaV2App(t);
  for(const [id,reference,testData] of [[1,'CAPA-V2-000001',0],[15,'CAPA-V2-000015',0],[100,'CAPA-V2-000100',0],[1000,'CAPA-V2-001000',0],[1001,'TEST-CAPA-V2-001',1]]) {
    app.db.prepare('INSERT INTO capa_v2_records(id,capa_no,title,description,capa_type,department,date_issued,due_date,root_cause,created_by,is_test_data) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(id,reference,'Existing CAPA '+id,fields.description,fields.capaType,fields.department,fields.dateIssued,fields.dueDate,fields.rootCause,app.users.owner.id,testData);
    app.db.prepare('INSERT INTO capa_v2_events(capa_id,actor_id,action,after_json) VALUES (?,?,?,?)').run(id,app.users.owner.id,'create',JSON.stringify({capa_no:reference}));
  }
  const snapshot=()=>JSON.stringify(['capa_v2_records','capa_v2_events','tickets','ticket_attachments','ticket_comments','ticket_events','users'].map(table=>app.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
  const original=snapshot();
  const browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
  const context=await browser.newContext();
  await context.addCookies([{name:'connect.sid',value:app.users.owner.cookie.slice('connect.sid='.length),url:app.origin}]);
  const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(app.origin+'/?login=admin&view=capa-register');
  const panel=page.locator('#information-view');
  for(const view of ['capa-register','capa-actions']){
    if(view==='capa-actions'){await page.getByRole('button',{name:'Back to CAPA Register',exact:true}).click();await page.locator(`[data-view="${view}"]`).click();}
    await panel.locator('.capa-table tbody tr').first().waitFor();
    assert.deepEqual(await panel.locator('.capa-table tbody tr td:first-child').allTextContents(),['TEST-CAPA-001 — TEST DATA','CAPA-1000','CAPA-100','CAPA-015','CAPA-001']);
    await panel.locator('[name="q"]').fill('CAPA-015');
    const response=page.waitForResponse(r=>r.url().includes('/api/capa/reports?')&&new URL(r.url()).searchParams.get('q')==='CAPA-015');
    await panel.getByRole('button',{name:'Apply filters',exact:true}).click();await response;
    await panel.locator('.capa-table tbody tr[data-capa-id="15"]').waitFor();
    assert.equal(await panel.locator('.capa-table tbody tr').count(),1);
    await panel.getByRole('button',{name:'View report',exact:true}).click();
    await page.locator('.capa-report-drawer .capa-report').first().waitFor();
    assert.equal(await page.locator('.capa-detail-reference').innerText(),'CAPA-015');
    const gap=await page.evaluate(()=>document.querySelector('.capa-detail-reference').getBoundingClientRect().top-document.querySelector('.capa-detail-navigation button').getBoundingClientRect().bottom);
    assert.ok(gap>=16&&gap<=40,`CAPA navigation gap ${gap}px`);
    assert.match(await page.locator('.native-capa-history').first().textContent(),/CAPA-015/);
    assert.equal((await panel.textContent()).includes('CAPA-V2-'),false);
    assert.equal((await app.request('/reports/15')).body.data.capaNo,'CAPA-V2-000015');
  }
  if(await page.locator('.capa-report-drawer').count()){await page.getByRole('button',{name:'Back to CAPA Register',exact:true}).click();await page.locator('.capa-report-drawer').waitFor({state:'detached'});}
  await page.locator('[data-view="capa-dashboard"]').click();await panel.locator('.capa-kpis').waitFor();
  assert.match(await panel.innerText(),/Real CAPA records: 4 · TEST DATA: 1/);
  assert.equal(snapshot(),original,'presentation must not change saved references, histories, Ticketing or users');
  assert.deepEqual(errors,[]);
});
