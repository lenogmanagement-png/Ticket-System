import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync,mkdirSync,writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import bcrypt from 'bcryptjs';
import { chromium } from 'playwright-core';
import { isolatedApp } from './isolatedApp.js';
import { startMockLenog } from './mockLenog.js';
import { fields,isoFields,fillIsoFields,fillCapaBase,reviewCapa,showCapaField } from './capaV2Fixture.js';

const folder=new URL('../generated-artifacts/capa-session-protection/',import.meta.url);mkdirSync(folder,{recursive:true});
const executablePath=process.env.TEST_CHROMIUM_PATH||spawnSync('which',['chromium'],{encoding:'utf8'}).stdout.trim();
const claims={sub:'capa-active-worker',email:'capa-active@fixture.test',email_verified:true,name:'Active CAPA Employee'};
async function fixture(t,sso=true){
  const app=await isolatedApp(t,{developmentPreview:true});app.db.exec(readFileSync(new URL('../schema/capa-v2-development.sql',import.meta.url),'utf8'));
  let portal;
  if(sso){portal=await startMockLenog(app.root,{clientId:'capa-session-client',clientSecret:'capa-session-secret'});t.after(()=>portal.close());}
  await app.start({NODE_ENV:'development',TICKETING_DEV_PREVIEW:'1',TICKETING_DEV_CAPA_V2:'1',...(sso?{SSO_ISSUER:portal.issuer,SSO_CLIENT_ID:'capa-session-client',SSO_CLIENT_SECRET:'capa-session-secret',NODE_TLS_REJECT_UNAUTHORIZED:'0'}:{})});
  return {...app,portal};
}
const liveSession=app=>app.db.prepare('SELECT sid,data,expires FROM sessions').all().map(row=>({...row,data:JSON.parse(row.data)})).find(row=>row.data.userId&&row.data.portal);
function changeSession(app,change){const row=liveSession(app);change(row.data);app.db.prepare('UPDATE sessions SET data=? WHERE sid=?').run(JSON.stringify(row.data),row.sid);return row;}
async function browserPage(t,app){
  const browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());const context=await browser.newContext({ignoreHTTPSErrors:true});
  await context.addCookies([{name:'mock-identity',value:app.portal.browserIdentity(claims),domain:'127.0.0.1',path:'/',sameSite:'None',secure:true}]);
  const page=await context.newPage(),errors=[];page.on('pageerror',error=>errors.push(error.message));page.on('dialog',dialog=>dialog.accept());
  await page.goto(app.origin+'/?view=capa-submit');await page.locator('[data-capa-draft="create"]').waitFor();return{page,context,errors};
}
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(check,timeout=15000){const deadline=Date.now()+timeout;while(Date.now()<deadline){if(await check())return;await wait(100);}assert.fail('Condition did not become true before the deadline.');}
async function saved(app,n=1){await until(()=>app.db.prepare('SELECT count(*) AS n FROM capa_v2_records WHERE status=\'Draft\'').get().n===n);}

test('actual password session heartbeat renews cookie/store securely; expiry, wrong owner and cross-origin requests stay denied',async t=>{
  const app=await fixture(t,false),password='fixture-session-password';const user=app.db.prepare('INSERT INTO users(name,email,password_hash,role) VALUES (?,?,?,?)').run('Activity Admin','activity@fixture.test',await bcrypt.hash(password,8),'admin').lastInsertRowid;
  let response=await fetch(app.origin+'/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:'activity@fixture.test',password,portal:'admin'})});assert.equal(response.status,200);const cookie=response.headers.getSetCookie().find(value=>value.startsWith('connect.sid=')).split(';')[0];
  const session=app.db.prepare('SELECT sid,data FROM sessions').all().find(row=>JSON.parse(row.data).userId===user),data=JSON.parse(session.data);data.cookie.expires=new Date(Date.now()+30000).toISOString();app.db.prepare('UPDATE sessions SET data=?,expires=? WHERE sid=?').run(JSON.stringify(data),Date.now()+30000,session.sid);
  const request=(body,headers={})=>fetch(app.origin+'/api/auth/activity',{method:'POST',headers:{Cookie:cookie,'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
  response=await request({scope:'capa',userId:user});assert.equal(response.status,200);const result=await response.json();assert.equal(result.user.id,user);assert.ok(result.expiresAt>Date.now()+29*86400000);assert.ok(result.expiresAt<=Date.now()+30*86400000+1000);
  const issued=response.headers.get('set-cookie');assert.match(issued,/HttpOnly/);assert.match(issued,/SameSite=Lax/);assert.ok(app.db.prepare('SELECT expires FROM sessions WHERE sid=?').get(session.sid).expires>Date.now()+29*86400000);
  assert.equal((await request({scope:'capa',userId:user+1})).status,403);assert.equal((await request({scope:'other',userId:user})).status,403);assert.equal((await request({scope:'capa',userId:user},{Origin:'https://different.invalid'})).status,403);
  app.db.prepare('UPDATE sessions SET expires=? WHERE sid=?').run(Date.now()-1,session.sid);assert.equal((await request({scope:'capa',userId:user})).status,401);assert.equal(app.db.prepare('SELECT sid FROM sessions WHERE sid=?').get(session.sid),undefined);assert.equal(app.db.prepare('SELECT count(*) AS n FROM capa_v2_records').get().n,0);
});

test('active long CAPA work renews real OIDC sessions, survives a missed expiry and submits the one autosaved record',{timeout:120000,skip:!executablePath},async t=>{
  const app=await fixture(t),{page,context,errors}=await browserPage(t,app);const original=changeSession(app,data=>{data.portal.expiresAt=Date.now()+120000;});
  const form=page.locator('[data-capa-draft="create"]');let navigations=0;page.on('request',request=>{if(request.isNavigationRequest()&&request.frame()===page.mainFrame())navigations++;});
  await showCapaField(form,'description');await form.locator('[name="description"]').fill('LONG_CAPA_SESSION_MARKER: initial extensive work');
  await until(()=>{const session=liveSession(app);return session&&session.sid!==original.sid;});let current=liveSession(app);assert.equal(current.data.ssoLoginAt,original.data.ssoLoginAt);assert.ok(current.data.portal.expiresAt>Date.now()+500000);assert.notEqual(current.data.portal.token,original.data.portal.token);
  await fillCapaBase(form);
  await fillIsoFields(form,{...isoFields,namesInvolved:'Person One\nPerson Two',preventiveRequired:'YES'});
  const fillAction=async(entry,description)=>{for(const[name,value]of Object.entries({description,proposedPersonnel:'Proposed Inspector',dueDate:'2026-11-12'}))await entry.locator(`[data-action-field="${name}"]`).fill(value);};
  await form.getByRole('button',{name:'+ Add Corrective Action',exact:true}).click();await fillAction(form.locator('[data-action-type="Corrective"] .native-capa-proposed-action').last(),'Second corrective marker');
  await form.getByRole('button',{name:'+ Add Preventive Action',exact:true}).click();await fillAction(form.locator('[data-action-type="Preventive"] .native-capa-proposed-action').last(),'Second preventive marker');
  await showCapaField(form,'description');await form.locator('[name="description"]').fill('LONG_CAPA_SESSION_MARKER: '+('Extensive finding and follow-up. '.repeat(40)));await saved(app);
  await until(()=>app.db.prepare('SELECT count(*) AS n FROM capa_v2_actions').get().n===4);await page.locator('.capa-draft-status').filter({hasText:'Last saved'}).waitFor();
  const recordId=app.db.prepare('SELECT id FROM capa_v2_records').get().id;
  // A real outage carries the server token past its shortened test lifetime.
  // No mocked auth responses: the actual expiry middleware must deny it.
  current=changeSession(app,data=>{data.portal.expiresAt=Date.now()+2000;});await context.setOffline(true);await showCapaField(form,'rootCause');await form.locator('[name="rootCause"]').fill('OFFLINE_ROOT_MARKER');await page.waitForTimeout(6000);assert.equal(await form.locator('[name="rootCause"]').inputValue(),'OFFLINE_ROOT_MARKER');
  await context.setOffline(false);await page.evaluate(()=>refreshSessionRole());await until(()=>{const session=liveSession(app);return session&&session.sid!==current.sid;});assert.equal(liveSession(app).data.ssoLoginAt,original.data.ssoLoginAt);
  await until(()=>app.db.prepare('SELECT root_cause FROM capa_v2_records WHERE id=?').get(recordId).root_cause==='OFFLINE_ROOT_MARKER');
  // Continue interacting across more than one polling/heartbeat interval.
  const start=Date.now();let revision=0;while(Date.now()-start<22000){await showCapaField(form,'rootCause');await form.locator('[name="rootCause"]').fill(`EXTENDED_ROOT_MARKER_${revision++}`);await page.waitForTimeout(4000);}
  await form.getByRole('button',{name:'Save as Draft',exact:true}).click();await until(()=>app.db.prepare('SELECT root_cause FROM capa_v2_records').get().root_cause.startsWith('EXTENDED_ROOT_MARKER_'));
  assert.equal(navigations,0);assert.equal(await page.locator('.session-notice').isVisible(),false);assert.equal(await form.locator('.native-capa-proposed-action').count(),4);assert.equal(app.db.prepare('SELECT count(*) AS n FROM capa_v2_records').get().n,1);
  for(const path of ['/api/capa/dashboard','/api/capa/reports','/api/capa/config'])assert.equal((await context.request.get(app.origin+path)).status(),200);
  const pointerValues=await page.evaluate(()=>Object.entries(sessionStorage).filter(([key])=>key.startsWith('lenog-capa-draft-pointer-')));assert.equal(pointerValues.length,1);assert.doesNotMatch(JSON.stringify(pointerValues),/LONG_CAPA_SESSION_MARKER|Person One|Second corrective|Proposed Inspector|EXTENDED_ROOT/);
  await page.screenshot({path:new URL('active-saved.png',folder).pathname,fullPage:true});
  await until(()=>page.evaluate(()=>!window.CapaViews.hasDrafts()));
  const beforeRefresh=app.db.prepare('SELECT * FROM capa_v2_records').get();
  await page.reload();await form.waitFor();assert.equal(await form.locator('[name="description"]').inputValue(),beforeRefresh.description);assert.equal(await form.locator('[name="rootCause"]').inputValue(),beforeRefresh.root_cause);
  assert.equal(await form.locator('[name="dateIssued"]').inputValue(),fields.dateIssued);assert.equal(await form.locator('[name="dueDate"]').count(),0);assert.equal(await form.locator('[name="reportFields.executiveSummary"]').inputValue(),isoFields.executiveSummary);
  assert.deepEqual(await form.locator('.native-capa-personnel-entry input').evaluateAll(inputs=>inputs.map(input=>input.value)),['Person One','Person Two']);assert.equal(await form.locator('.native-capa-proposed-action').count(),4);assert.equal(await form.locator('[data-action-type="Corrective"] textarea').last().inputValue(),'Second corrective marker');assert.equal(await form.locator('[data-action-type="Preventive"] textarea').last().inputValue(),'Second preventive marker');
  assert.equal(await form.locator('[data-action-type="Preventive"] [data-action-field="dueDate"]').last().inputValue(),'2026-11-12');assert.equal(app.db.prepare('SELECT count(*) AS n FROM capa_v2_records').get().n,1);
  await page.evaluate(()=>refreshCurrentView());assert.equal(await form.locator('[name="description"]').inputValue(),beforeRefresh.description);assert.equal(await form.locator('.native-capa-proposed-action').count(),4,'a restored form survives the next background refresh');
  await showCapaField(form,'description');await form.locator('[name="description"]').fill('Finding verified after extended draft editing.');await reviewCapa(form);await form.getByRole('button',{name:'Submit CAPA',exact:true}).click();await page.getByRole('button',{name:'Download PDF',exact:true}).waitFor();assert.equal(app.db.prepare('SELECT count(*) AS n FROM capa_v2_records').get().n,1);assert.equal(app.db.prepare('SELECT status FROM capa_v2_records').get().status,'Open');assert.equal(app.db.prepare('SELECT count(*) AS n FROM capa_v2_actions').get().n,4);assert.equal(app.db.prepare('SELECT count(*) AS n FROM tickets').get().n,0);assert.deepEqual(errors,[]);
  writeFileSync(new URL('renewal-evidence.json',folder),JSON.stringify({actualOidcAuthorizations:app.portal.navigationEvents().filter(event=>event.kind==='authorize').length,sessionIdRotated:true,absoluteDeadlinePreserved:true,autosavedRecords:1,actions:4,submittedRecordId:recordId,automaticMainDocumentNavigations:navigations-1,intentionalRefreshes:1,allSectionsRestored:true,extendedInteractionMs:Date.now()-start},null,2));
});

test('saved Draft restores after refresh/navigation; unavoidable expiry retains work, same-account reauthentication resumes, other accounts cannot see/save it',{timeout:120000,skip:!executablePath},async t=>{
  const app=await fixture(t),{page,context,errors}=await browserPage(t,app);let form=page.locator('[data-capa-draft="create"]');
  await showCapaField(form,'title');await form.locator('[name="title"]').fill('RECOVERABLE_CAPA_MARKER');await showCapaField(form,'description');await form.locator('[name="description"]').fill('Private detailed finding');await showCapaField(form,'rootCause');await form.locator('[name="rootCause"]').fill('Private cause');
  await form.getByRole('button',{name:'Save as Draft',exact:true}).click();await saved(app);const owner=liveSession(app).data.userId,recordId=app.db.prepare('SELECT id FROM capa_v2_records').get().id;
  await page.reload();form=page.locator('[data-capa-draft="create"]');await form.waitFor();assert.equal(await form.locator('[name="title"]').inputValue(),'RECOVERABLE_CAPA_MARKER');assert.match(await page.locator('.capa-draft-status').textContent(),/Recovered saved Draft/);
  await page.locator('[data-view="capa-register"]').click();await page.getByRole('button',{name:'View report',exact:true}).click();await page.getByRole('button',{name:'Edit CAPA',exact:true}).click();form=page.locator('[data-capa-draft="edit"]');await showCapaField(form,'description');await form.locator('[name="description"]').fill('EDIT_DRAFT_RECOVERY_MARKER');await form.getByRole('button',{name:'Save as Draft',exact:true}).click();await until(()=>app.db.prepare('SELECT description FROM capa_v2_records').get().description==='EDIT_DRAFT_RECOVERY_MARKER');
  await page.reload();form=page.locator('[data-capa-draft="edit"]');await form.waitFor();assert.equal(await form.locator('[name="description"]').inputValue(),'EDIT_DRAFT_RECOVERY_MARKER');
  // Stop new browser activity requests and drain any valid heartbeat/check
  // before forcing expiry. Otherwise refreshSessionRole can legitimately reuse
  // a successful request that began before this test changed the database row.
  await context.setOffline(true);await showCapaField(form,'description');await form.locator('[name="description"]').fill('UNSAVED_EXPIRY_MARKER');await page.waitForLoadState('networkidle');
  app.db.prepare('UPDATE sessions SET expires=? WHERE sid=?').run(Date.now()-1,liveSession(app).sid);
  // APIRequestContext makes an actual server request independently of the
  // browser's offline emulation; no authentication response is mocked.
  assert.equal((await context.request.get(app.origin+'/api/auth/me')).status(),401);
  await context.setOffline(false);assert.equal(await page.evaluate(()=>refreshSessionRole()),false);await page.locator('.session-notice:not(.hidden)').waitFor();assert.match(await page.locator('.session-notice').textContent(),/Session expired/);assert.equal(await form.locator('[name="description"]').inputValue(),'UNSAVED_EXPIRY_MARKER');assert.equal((await context.request.patch(`${app.origin}/api/capa/reports/${recordId}`,{data:{version:1,title:'Unauthorized'}})).status(),401);
  const popupPromise=page.waitForEvent('popup');await page.getByRole('button',{name:'Continue sign-in',exact:true}).click();const popup=await popupPromise;await popup.waitForEvent('close');await page.evaluate(()=>refreshSessionRole());await until(()=>app.db.prepare('SELECT description FROM capa_v2_records').get().description==='UNSAVED_EXPIRY_MARKER');assert.equal(await form.locator('[name="description"]').inputValue(),'UNSAVED_EXPIRY_MARKER');
  // Explicitly sign out in this disposable context, then sign in as a different
  // real OIDC identity. The original document must mask and refuse that work.
  await context.request.post(app.origin+'/api/auth/logout');await page.evaluate(()=>refreshSessionRole());await context.addCookies([{name:'mock-identity',value:app.portal.browserIdentity({...claims,sub:'other-capa-user',email:'other-capa@fixture.test',name:'Other Employee'}),domain:'127.0.0.1',path:'/',sameSite:'None',secure:true}]);
  const otherPopupPromise=page.waitForEvent('popup');await page.getByRole('button',{name:'Continue sign-in',exact:true}).click();const otherPopup=await otherPopupPromise;await otherPopup.waitForEvent('close');await page.evaluate(()=>refreshSessionRole());assert.equal(await page.locator('#information-view').isVisible(),false);assert.match(await page.locator('.session-notice').textContent(),/different account/);
  const changed=await context.request.post(app.origin+'/api/capa/reports',{headers:{'X-LENOG-CAPA-Owner':String(owner),'Idempotency-Key':'identity-mismatch-protection'},data:{...fields,draft:true}});assert.equal(changed.status(),403);assert.equal((await changed.json()).code,'CAPA_IDENTITY_CHANGED');assert.equal((await context.request.get(`${app.origin}/api/capa/reports/${recordId}`)).status(),404);
  const newUser=liveSession(app).data.userId;assert.notEqual(newUser,owner);assert.equal(app.db.prepare('SELECT count(*) AS n FROM capa_v2_records WHERE created_by=?').get(newUser).n,0);assert.equal(app.db.prepare('SELECT count(*) AS n FROM capa_v2_records').get().n,1);assert.deepEqual(errors,[]);
});

test('unknown autosave response retries its original key without duplicate records; absolute SSO expiry is not extended',{timeout:60000,skip:!executablePath},async t=>{
  const app=await fixture(t),{page,context,errors}=await browserPage(t,app);const form=page.locator('[data-capa-draft="create"]');let lost=false;
  await page.route('**/api/capa/reports',async route=>{
    if(route.request().method()==='POST'&&!lost){lost=true;await route.fetch();return route.abort('failed');}return route.continue();
  });
  await showCapaField(form,'title');await form.locator('[name="title"]').fill('UNKNOWN_RESPONSE_MARKER');await form.getByRole('button',{name:'Save as Draft',exact:true}).click();await saved(app);await showCapaField(form,'description');await form.locator('[name="description"]').fill('LATEST_AFTER_UNKNOWN_RESPONSE');await form.getByRole('button',{name:'Save as Draft',exact:true}).click();await until(()=>app.db.prepare('SELECT description FROM capa_v2_records').get().description==='LATEST_AFTER_UNKNOWN_RESPONSE');assert.equal(app.db.prepare('SELECT count(*) AS n FROM capa_v2_records').get().n,1);assert.equal(app.db.prepare('SELECT next_number FROM capa_v2_counter').get().next_number,1);
  changeSession(app,data=>{data.ssoLoginAt=Date.now()-86400001;});const result=await context.request.post(app.origin+'/api/auth/activity',{data:{scope:'capa',userId:liveSession(app).data.userId}});assert.equal(result.status(),401);assert.equal((await context.request.get(app.origin+'/api/auth/lenog/login?background=1',{maxRedirects:0})).headers().location,'/auth-resumed.html?sso_error=expired');await page.evaluate(()=>refreshSessionRole());assert.equal(await form.locator('[name="description"]').inputValue(),'LATEST_AFTER_UNKNOWN_RESPONSE');assert.equal(await page.locator('.session-notice').isVisible(),true);assert.deepEqual(errors,[]);
});
