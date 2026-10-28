import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync,writeFileSync,readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { spawnSync } from 'node:child_process';
import { isolatedApp } from './isolatedApp.js';
import { startMockLenog } from './mockLenog.js';
import { fields,isoFields,fillCapaBase,fillIsoFields,showCapaField } from './capaV2Fixture.js';
const folder=new URL('../generated-artifacts/session-root-cause/',import.meta.url);mkdirSync(folder,{recursive:true});
const claims={sub:'root-session-user',email:'root-session@fixture.invalid',name:'Session worker',email_verified:true};
export async function fixture(t,options={}){
 const app=await isolatedApp(t,{developmentPreview:true});
 const portal=await startMockLenog(app.root,{clientId:'root-client',clientSecret:'root-secret',...options});t.after(()=>portal.close());
 if(options.capa)app.db.exec(readFileSync(new URL('../schema/capa-v2-development.sql',import.meta.url),'utf8'));
 const settings={...(options.capa?{TICKETING_DEV_CAPA_V2:'1'}:{}),NODE_ENV:'development',TICKETING_DEV_PREVIEW:'1',SSO_ISSUER:portal.issuer,SSO_CLIENT_ID:'root-client',SSO_CLIENT_SECRET:'root-secret',NODE_TLS_REJECT_UNAUTHORIZED:'0',...(options.navigation?{LOS_PORTAL_URL:portal.networkOrigin}:{})};await app.start(settings);
 let cookie='';const request=async(path,{method='GET',body,ownCookie=cookie}={})=>{const response=await fetch(app.origin+path,{method,redirect:'manual',headers:{Cookie:ownCookie,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});for(const header of response.headers.getSetCookie())if(header.startsWith('connect.sid='))cookie=header.split(';')[0];return response;};
 const login=await request('/api/auth/lenog/login');await request('/api/auth/lenog/callback?'+portal.authorize(login.headers.get('location'),claims));
 return {...app,portal,settings,request,get cookie(){return cookie;}};
}
function active(app){return app.db.prepare('SELECT sid,data FROM sessions').all().map(r=>({...r,data:JSON.parse(r.data)})).find(r=>r.data.userId);}
test('provider-issued lifetime is respected instead of silently forcing ten minutes for navigation sessions',async t=>{
 const app=await fixture(t,{navigation:true,tokenLifetime:3600});const s=active(app);
 const seconds=Math.round((s.data.portal.expiresAt-Date.now())/1000);writeFileSync(new URL('lifetime-reproduction.json',folder),JSON.stringify({providerSeconds:3600,applicationSeconds:seconds}));assert.ok(seconds>3500,`Provider issued 3600 seconds; local application enforced ${seconds}`);
});
test('simultaneous expired-token requests keep a single bound recovery session rather than rotating competing cookies',async t=>{
 const app=await fixture(t);const s=active(app);s.data.portal.expiresAt=Date.now()-1;app.db.prepare('UPDATE sessions SET data=? WHERE sid=?').run(JSON.stringify(s.data),s.sid);
 const cookie=app.cookie,responses=await Promise.all(Array.from({length:5},()=>app.request('/api/auth/me',{ownCookie:cookie})));
 const rows=app.db.prepare('SELECT sid,data FROM sessions').all().map(r=>({...r,data:JSON.parse(r.data)}));const bindings=rows.filter(r=>r.data.reauthBinding);
 const observed={statuses:responses.map(r=>r.status),recoverySessionRows:bindings.length,clearingResponses:responses.filter(r=>r.headers.getSetCookie().some(h=>h.includes('1970'))).length,distinctNewCookies:new Set(responses.flatMap(r=>r.headers.getSetCookie().filter(h=>h.startsWith('connect.sid=')&&!h.includes('1970')).map(h=>h.split(';')[0]))).size};writeFileSync(new URL('concurrent-expiry-reproduction.json',folder),JSON.stringify(observed,null,2));
 assert.ok(responses.every(r=>r.status===401));assert.equal(bindings.length,1,'Concurrent expiry must not create multiple competing recovery sessions');assert.equal(bindings[0].sid,s.sid,'Token expiry must not rotate the authentication-session cookie');
});
const executablePath=spawnSync('which',['chromium'],{encoding:'utf8'}).stdout.trim();
test('cross-site Lax Portal cookies cannot support iframe-only silent renewal',{timeout:45000,skip:!executablePath},async t=>{
 const app=await fixture(t);const browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
 const context=await browser.newContext({ignoreHTTPSErrors:true});await context.addCookies([{name:'mock-identity',value:app.portal.browserIdentity(claims),domain:'127.0.0.1',path:'/',sameSite:'Lax',secure:true}]);
 const page=await context.newPage();await page.goto(app.origin);await page.locator('#app-view:not(.hidden)').waitFor();
 const s=app.db.prepare('SELECT sid,data FROM sessions').all().map(r=>({...r,data:JSON.parse(r.data)})).findLast(r=>r.data.userId);s.data.portal.expiresAt=Date.now()+30000;app.db.prepare('UPDATE sessions SET data=? WHERE sid=?').run(JSON.stringify(s.data),s.sid);
 let failed=false;page.on('response',response=>{if(response.url().includes('/api/oidc/auth')&&response.status()===401)failed=true;});await page.evaluate(()=>refreshSessionRole());
 writeFileSync(new URL('cross-site-frame-reproduction.json',folder),JSON.stringify({frameAuthorizationDenied:failed,localSessionStillValid:(await context.request.get(app.origin+'/api/auth/me')).status()===200}));
 assert.equal(failed,true,'Real browser must reproduce cookie-blocked silent authorization');assert.equal(await page.locator('.session-notice').isVisible(),false,'A failed iframe must not sign out a still-valid application session');
});

test('refresh grants rotate encrypted credentials once across concurrent requests and survive restart without cookie rotation',async t=>{
 const app=await fixture(t,{refreshTokens:true,tokenLifetime:3600});const original=active(app);assert.ok(original.data.portal.refreshToken);assert.match(original.data.portal.refreshToken,/^[\w-]+\.[\w-]+\.[\w-]+$/);
 original.data.portal.expiresAt=Date.now()-1;app.db.prepare('UPDATE sessions SET data=? WHERE sid=?').run(JSON.stringify(original.data),original.sid);app.portal.setRefreshDelay(100);
 const cookie=app.cookie,responses=await Promise.all(Array.from({length:8},()=>app.request('/api/auth/me',{ownCookie:cookie})));assert.ok(responses.every(r=>r.status===200),JSON.stringify(responses.map(r=>r.status)));
 const renewed=active(app);assert.equal(renewed.sid,original.sid);assert.equal(renewed.data.ssoLoginAt,original.data.ssoLoginAt);assert.notEqual(renewed.data.portal.token,original.data.portal.token);assert.notEqual(renewed.data.portal.refreshToken,original.data.portal.refreshToken);assert.equal(app.portal.navigationEvents().filter(e=>e.kind==='refresh').length,1);
 const payload=await responses[0].json();assert.equal(payload.renewal.strategy,'refresh_token');assert.doesNotMatch(JSON.stringify(payload),/refreshToken|access_token|refresh_token"\s*:/);
 await app.stop();await app.start(app.settings);assert.equal((await app.request('/api/auth/me')).status,200);assert.equal(active(app).sid,original.sid);
 const s=active(app);s.data.ssoLoginAt=Date.now()-86400001;app.db.prepare('UPDATE sessions SET data=? WHERE sid=?').run(JSON.stringify(s.data),s.sid);assert.equal((await app.request('/api/auth/me')).status,401);assert.equal(app.portal.navigationEvents().filter(e=>e.kind==='refresh').length,1,'Absolute expiry must never refresh');
});
test('temporary provider failure does not revoke the session; denied refresh cannot authorize API access',async t=>{
 const app=await fixture(t,{refreshTokens:true});const original=active(app);original.data.portal.expiresAt=Date.now()-1;app.db.prepare('UPDATE sessions SET data=? WHERE sid=?').run(JSON.stringify(original.data),original.sid);
 app.portal.setRefreshStatus(503);assert.equal((await app.request('/api/auth/me')).status,503);assert.equal(active(app).sid,original.sid);assert.equal(active(app).data.portal.refreshToken,original.data.portal.refreshToken);
 app.portal.setRefreshStatus(null);const retry=active(app);delete retry.data.portal.refreshRetryAt;app.db.prepare('UPDATE sessions SET data=? WHERE sid=?').run(JSON.stringify(retry.data),retry.sid);assert.equal((await app.request('/api/auth/me')).status,200);
 const s=active(app);s.data.portal.expiresAt=Date.now()-1;app.db.prepare('UPDATE sessions SET data=? WHERE sid=?').run(JSON.stringify(s.data),s.sid);app.portal.revoke(claims.sub);
 assert.equal((await app.request('/api/tickets')).status,401);assert.equal(active(app),undefined);assert.equal(app.db.prepare('SELECT count(*) AS n FROM tickets').get().n,0);
});
test('an in-flight revalidation cannot resurrect a session after explicit logout',async t=>{
 const app=await fixture(t);const s=active(app);s.data.portal.checkedAt=0;app.db.prepare('UPDATE sessions SET data=? WHERE sid=?').run(JSON.stringify(s.data),s.sid);app.portal.setUserInfoDelay(300);
 const cookie=app.cookie,pending=app.request('/api/auth/me',{ownCookie:cookie});await new Promise(resolve=>setTimeout(resolve,100));assert.equal((await app.request('/api/auth/logout',{method:'POST',ownCookie:cookie})).status,200);await pending;
 assert.equal(app.db.prepare('SELECT count(*) AS n FROM sessions WHERE sid=?').get(s.sid).n,0,'Late writes must not recreate a logged-out SID');assert.equal((await app.request('/api/auth/me',{ownCookie:cookie})).status,401);
});

test('active CAPA editing survives cookie-blocked Portal, token expiry, network outage, lost saves, restart and module navigation; stale edits stay blocked', {timeout:120000,skip:!executablePath},async t=>{
 const app=await fixture(t,{capa:true,refreshTokens:true}),browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
 const context=await browser.newContext({ignoreHTTPSErrors:true});await context.addCookies([{name:'mock-identity',value:app.portal.browserIdentity(claims),domain:'127.0.0.1',path:'/',sameSite:'Lax',secure:true}]);
 const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));await page.goto(app.origin+'/?view=capa-submit');const form=page.locator('[data-capa-draft="create"]');await form.waitFor();
 let documents=0;page.on('request',r=>{if(r.isNavigationRequest()&&r.frame()===page.mainFrame())documents++;});await page.evaluate(()=>{window.sessionDocumentMarker=crypto.randomUUID();window.originalCapaForm=document.querySelector('[data-capa-draft="create"]');});
 const marker=await page.evaluate(()=>sessionDocumentMarker);
 await fillCapaBase(form);await fillIsoFields(form);await showCapaField(form,'description');await form.locator('[name="description"]').fill('EXTENDED_CAPA_PRIVATE_CONTENT '+('Detailed finding. '.repeat(180)));
 const save=async()=>{await form.getByRole('button',{name:'Save as Draft',exact:true}).click();await form.locator('button:not(:disabled)').filter({hasText:/^Save as Draft$/}).waitFor();};await save();
 let record=app.db.prepare('SELECT * FROM capa_v2_records').get();assert.equal(app.db.prepare('SELECT count(*) AS n FROM capa_v2_records').get().n,1);
 const current=()=>app.db.prepare('SELECT sid,data FROM sessions').all().map(r=>({...r,data:JSON.parse(r.data)})).findLast(r=>r.data.userId);
 let session=current();session.data.portal.expiresAt=Date.now()+45000;app.db.prepare('UPDATE sessions SET data=? WHERE sid=?').run(JSON.stringify(session.data),session.sid);
 await page.evaluate(()=>refreshSessionRole());assert.equal(current().sid,session.sid);assert.equal(await page.locator('.session-notice').isVisible(),false);
 await showCapaField(form,'reportFields.issueSummary');const step=await form.locator('[aria-current="step"]').textContent();
 await context.setOffline(true);await form.locator('[name="reportFields.issueSummary"]').fill('OFFLINE_PRIVATE_SUMMARY');await page.waitForTimeout(2500);
 session=current();session.data.portal.expiresAt=Date.now()-1;app.db.prepare('UPDATE sessions SET data=? WHERE sid=?').run(JSON.stringify(session.data),session.sid);await context.setOffline(false);assert.equal(await page.evaluate(()=>refreshSessionRole()),true);await save();
 assert.equal(await form.locator('[aria-current="step"]').textContent(),step);assert.equal(await form.locator('[name="reportFields.issueSummary"]').inputValue(),'OFFLINE_PRIVATE_SUMMARY');assert.equal(await page.evaluate(()=>originalCapaForm===document.querySelector('[data-capa-draft="create"]')),true);
 const beforeUpdateVersion=app.db.prepare('SELECT version FROM capa_v2_records').get().version;let lost=false,unauthorized=false;await page.route('**/api/capa/reports/*',async route=>{if(route.request().method()==='PATCH'&&!unauthorized){unauthorized=true;return route.fulfill({status:401,json:{error:'Controlled stale authentication response'}});}if(route.request().method()==='PATCH'&&!lost){lost=true;await route.fetch();return route.abort('failed');}return route.continue();});
 await showCapaField(form,'title');await form.locator('[name="title"]').fill('SAVE_RESPONSE_LOST');await save();await page.unroute('**/api/capa/reports/*');assert.equal(lost,true);
 assert.doesNotMatch(await form.innerText(),/Draft changed elsewhere|Review latest record/);record=app.db.prepare('SELECT * FROM capa_v2_records').get();assert.equal(record.title,'SAVE_RESPONSE_LOST');assert.equal(record.version,beforeUpdateVersion+1,'An authorization retry and lost response must commit the intended update once');
 await app.stop();await showCapaField(form,'rootCause');await form.locator('[name="rootCause"]').fill('BACKEND_RESTART_PRIVATE_CAUSE');await app.start(app.settings);assert.equal(await page.evaluate(()=>refreshSessionRole()),true);await save();assert.equal(app.db.prepare('SELECT root_cause FROM capa_v2_records').get().root_cause,'BACKEND_RESTART_PRIVATE_CAUSE');
 for(const view of ['dashboard','tickets','submit','uauc-dashboard','uauc-register','uauc-submit','uauc-actions','capa-submit']){
   // The ordinary user cannot open staff All Tickets; role checks remain enforced.
   if(view==='tickets')continue;await page.evaluate(view=>showView(view),view);
 }
 await form.waitFor();assert.equal(await form.locator('[name="rootCause"]').inputValue(),'BACKEND_RESTART_PRIVATE_CAUSE');assert.equal(await page.evaluate(()=>sessionDocumentMarker),marker);
 assert.equal(documents,0);assert.equal(app.portal.navigationEvents().filter(e=>e.kind==='authorize').length,1,'Only initial browser sign-in; renewals use no iframe');assert.ok(app.portal.navigationEvents().some(e=>e.kind==='refresh'));
 assert.doesNotMatch(await page.evaluate(()=>JSON.stringify({local:{...localStorage},session:{...sessionStorage}})),/EXTENDED_CAPA_PRIVATE_CONTENT|OFFLINE_PRIVATE_SUMMARY|BACKEND_RESTART_PRIVATE_CAUSE/);
 // A different tab's changed values must never be overwritten by a stale save.
 await context.setOffline(true);await showCapaField(form,'title');await form.locator('[name="title"]').fill('LOCAL_UNSAVED_CONFLICT');
 let latest=await (await app.request(`/api/capa/reports/${record.id}`)).json();const r=latest.data;
 const changed=await app.request(`/api/capa/reports/${record.id}`,{method:'PATCH',body:{title:'OTHER_TAB_NEWER_VALUE',description:r.description,department:r.department,capaType:r.capaType,dateIssued:r.dateIssued,dueDate:r.due_date,rootCause:r.rootCause,reportFields:r.reportFields,version:r.version}});assert.equal(changed.status,200);
 await context.setOffline(false);await save();assert.match(await form.innerText(),/Draft changed elsewhere/);assert.equal(await form.locator('[name="title"]').inputValue(),'LOCAL_UNSAVED_CONFLICT');assert.equal(app.db.prepare('SELECT title FROM capa_v2_records').get().title,'OTHER_TAB_NEWER_VALUE');
 assert.equal(app.db.prepare('SELECT count(*) AS n FROM capa_v2_records').get().n,1);assert.equal(app.db.prepare('SELECT count(*) AS n FROM tickets').get().n,0);assert.deepEqual(errors,[]);
 writeFileSync(new URL('active-edit-verification.json',folder),JSON.stringify({mainDocumentNavigations:documents,duplicateDrafts:0,lostUpdateRecovered:lost,staleUpdateBlocked:true,refreshGrants:app.portal.navigationEvents().filter(e=>e.kind==='refresh').length,privateContentInBrowserStorage:false},null,2));
});

test('a rejected renewal does not prematurely end independently verified valid access, and cannot extend expiry',async t=>{
 const app=await fixture(t,{refreshTokens:true});const s=active(app);s.data.portal.expiresAt=Date.now()+45000;app.db.prepare('UPDATE sessions SET data=? WHERE sid=?').run(JSON.stringify(s.data),s.sid);app.portal.setRefreshStatus(400);
 const response=await app.request('/api/auth/me');assert.equal(response.status,200);const saved=active(app);assert.equal(saved.data.portal.expiresAt,s.data.portal.expiresAt);assert.equal(saved.data.portal.refreshToken,undefined);assert.equal((await response.json()).renewal.strategy,'authorization_code');
 saved.data.portal.expiresAt=Date.now()-1;app.db.prepare('UPDATE sessions SET data=? WHERE sid=?').run(JSON.stringify(saved.data),saved.sid);assert.equal((await app.request('/api/tickets')).status,401);
});

test('returning after simulated inactivity renews without navigation; absolute expiry requires explicit sign-in and retains ticket files', {timeout:120000,skip:!executablePath},async t=>{
 const app=await fixture(t,{refreshTokens:true}),browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
 const context=await browser.newContext({ignoreHTTPSErrors:true});await context.addCookies([{name:'mock-identity',value:app.portal.browserIdentity(claims),domain:'127.0.0.1',path:'/',sameSite:'Lax',secure:true}]);const page=await context.newPage();await page.goto(app.origin);await page.locator('#app-view:not(.hidden)').waitFor();await page.evaluate(()=>showView('submit'));
 await page.locator('#ticket-form [name="title"]').fill('IDLE_PRIVATE_TICKET');await page.locator('#ticket-form [name="description"]').fill('Preserve after controlled idle expiry');await page.locator('#ticket-form [name="attachment"]').setInputFiles({name:'retained.png',mimeType:'image/png',buffer:Buffer.from('isolated attachment')});
 let documents=0;page.on('request',r=>{if(r.isNavigationRequest()&&r.frame()===page.mainFrame())documents++;});const getSession=()=>app.db.prepare('SELECT sid,data FROM sessions').all().map(r=>({...r,data:JSON.parse(r.data)})).findLast(r=>r.data.userId);
 const original=getSession();await page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,value:true});document.dispatchEvent(new Event('visibilitychange'));});original.data.portal.expiresAt=Date.now()-1;original.data.portal.checkedAt=Date.now()-301000;app.db.prepare('UPDATE sessions SET data=? WHERE sid=?').run(JSON.stringify(original.data),original.sid);
 await app.stop();await app.start(app.settings);await page.evaluate(()=>{Object.defineProperty(document,'hidden',{configurable:true,value:false});document.dispatchEvent(new Event('visibilitychange'));});assert.equal(await page.evaluate(()=>refreshSessionRole()),true);assert.equal(getSession().sid,original.sid);assert.equal(await page.locator('.session-notice').isVisible(),false);
 const capped=getSession();capped.data.ssoLoginAt=Date.now()-86400001;app.db.prepare('UPDATE sessions SET data=? WHERE sid=?').run(JSON.stringify(capped.data),capped.sid);assert.equal(await page.evaluate(()=>refreshSessionRole()),false);await page.locator('.session-notice:not(.hidden)').waitFor();assert.equal((await context.request.get(app.origin+'/api/tickets')).status(),401);
 const popupPromise=page.waitForEvent('popup');await page.getByRole('button',{name:'Continue sign-in',exact:true}).click();const popup=await popupPromise;await popup.waitForEvent('close');assert.equal(await page.evaluate(()=>refreshSessionRole()),true);
 assert.ok(getSession().data.ssoLoginAt>original.data.ssoLoginAt);assert.equal(await page.locator('#ticket-form [name="title"]').inputValue(),'IDLE_PRIVATE_TICKET');assert.equal(await page.locator('#ticket-form [name="attachment"]').evaluate(e=>e.files[0].name),'retained.png');assert.equal(documents,0);
 app.portal.setUserInfoStatus(claims.sub,401);const revoked=getSession();revoked.data.portal.checkedAt=0;app.db.prepare('UPDATE sessions SET data=? WHERE sid=?').run(JSON.stringify(revoked.data),revoked.sid);assert.equal((await context.request.get(app.origin+'/api/tickets')).status(),401);assert.equal(app.db.prepare('SELECT count(*) AS n FROM tickets').get().n,0);
});
