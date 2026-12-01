import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {isolatedApp} from './isolatedApp.js';
import {performanceApp,postgresAvailable} from './ticketPerformanceFixture.js';
import {issueFixtureSession,sessionFixture} from './fixtureSession.js';
import {postgresSql} from '../src/postgresSql.js';
import {chromium} from 'playwright-core';
import {spawnSync} from 'node:child_process';

async function fixture(t,postgres=false){
  const app=postgres?await performanceApp(t):await isolatedApp(t);
  const run=async(sql,...args)=>postgres?app.pool.query(postgresSql(sql),args):app.db.prepare(sql).run(...args);
  const get=async(sql,...args)=>postgres?(await app.pool.query(postgresSql(sql),args)).rows[0]:app.db.prepare(sql).get(...args);
  const all=async(sql,...args)=>postgres?(await app.pool.query(postgresSql(sql),args)).rows:app.db.prepare(sql).all(...args);
  if(!postgres)await run("INSERT INTO users(id,name,email,password_hash,role,ticketing_scope) VALUES(1,'OEBT Super Admin','super@synthetic.invalid','unused','admin','super_admin'),(2,'Employee','employee@synthetic.invalid','unused','user','legacy')");
  else await run("UPDATE users SET ticketing_scope='super_admin' WHERE id=1");
  await run("INSERT INTO users(id,name,email,password_hash,role,ticketing_scope) VALUES(21,'Existing Isaac','isaac@lenog.com.my','existing-hash','personnel','system_focal'),(22,'Other Focal','other@synthetic.invalid','unused','user','legacy')");
  await run("UPDATE system_categories SET primary_focal_id=21 WHERE id='project-hub'");
  await run("UPDATE system_categories SET primary_focal_id=22,backup_focal_id=21 WHERE id='hr'");
  const cookies={};
  for(const id of [1,2,21,22]){
    if(postgres){const s=sessionFixture(id,'isolated-ticket-performance-secret');await run('INSERT INTO sessions(sid,expires,data) VALUES(?,?,?)',s.sid,s.expires,s.data);cookies[id]=s.cookie;}
    else cookies[id]=issueFixtureSession(app.db,id,app.secret);
  }
  if(!postgres)await app.start();
  const request=(path,id=1,method='GET',body,key)=>fetch(app.origin+'/api'+path,{method,headers:{Cookie:cookies[id],...(body?{'Content-Type':'application/json'}:{}),...(key?{'Idempotency-Key':key}:{})},body:body?JSON.stringify(body):undefined});
  const json=async(path,id=1,method='GET',body,key,status=200)=>{const r=await request(path,id,method,body,key);const data=await r.json();assert.equal(r.status,status,JSON.stringify(data));return data;};
  const fields={title:'Project Hub synthetic request',description:'Synthetic scoped ticket',department:'Project',category:'Bug Fix',priority:'High',system_category_id:'project-hub'};
  const project=(await json('/tickets',2,'POST',fields,'scope-routing-fixture-key',201)).ticket;
  const unrelated=(await json('/tickets',2,'POST',{...fields,title:'PRIVATE HR RECORD',system_category_id:'hr'},undefined,201)).ticket;
  await run('UPDATE tickets SET created_by=21,assigned_to=21 WHERE id=?',unrelated.id);
  const legacy=await get("INSERT INTO tickets(title,description,status,created_by,assigned_to,system_category_id) VALUES ('Project Hub historical ticket','Keep original handler','New',2,22,'project-hub') RETURNING id");
  await run("INSERT INTO ticket_events(ticket_id,action,to_status,actor_id,note) VALUES (?,'submit','New',2,'Preserved history')",legacy.id);
  const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=','base64');
  for(const id of [project.id,unrelated.id])await run("INSERT INTO ticket_attachments(ticket_id,name,mime_type,size,data) VALUES (?,'fixture.png','image/png',?,?)",id,image.length,image);
  return {...app,run,get,all,cookies,request,json,fields,project,unrelated,legacy,image};
}

for(const postgres of [false,true])test(`${postgres?'PostgreSQL':'SQLite'} System Focal Admin is restricted across ticket APIs/reports; OEBT Super Admin and shared role survive`,{skip:postgres&&!postgresAvailable,timeout:60000},async t=>{
 const app=await fixture(t,postgres),{json,request,project,unrelated,legacy}=app;
 const beforeLegacy=await app.get('SELECT * FROM tickets WHERE id=?',legacy.id);
 const beforeUnrelated=await app.get('SELECT * FROM tickets WHERE id=?',unrelated.id);
 const identity=(await json('/auth/me',21)).user;
 assert.equal(identity.role,'personnel');assert.equal(identity.ticketing_access.mode,'system_focal');assert.deepEqual(identity.ticketing_access.system_ids,['project-hub']);
 assert.equal((await json('/auth/me',1)).user.ticketing_access.mode,'super_admin');
 assert.equal(project.assigned_to,21);
 // A legacy unrelated backup mapping cannot widen Isaac's explicitly Project Hub-only scope.
 await app.run("UPDATE system_categories SET primary_focal_id=NULL WHERE id='hr'");
 const backupDenied=(await json('/tickets',2,'POST',{...app.fields,title:'Unrelated backup scope check',system_category_id:'hr'},undefined,201)).ticket;
 assert.equal(backupDenied.assigned_to,null);assert.equal(backupDenied.routing_queue,'admin_triage');
 await app.run("UPDATE system_categories SET primary_focal_id=22 WHERE id='hr'");
 assert.equal((await json('/tickets',2,'POST',app.fields,'scope-routing-fixture-key')).ticket.id,project.id);
 assert.equal(Number((await app.get("SELECT count(*) AS n FROM ticket_notifications WHERE ticket_id=? AND kind='assignment'",project.id)).n),1);
 for(const query of ['', '?assigned=1','?monitor=1','?mine=0&include_removed=0&role=admin&ticketing_access[mode]=super_admin','?system_category=project-hub']){
   const data=await json('/tickets'+query,21);assert.ok(data.tickets.every(t=>t.system_category_id==='project-hub'));
   assert.ok(data.tickets.some(t=>t.id===legacy.id),'system-scoped history appears regardless of old assignee');
 }
 assert.equal((await json('/tickets?system_category=hr',21)).pagination.total,0);
 assert.equal((await json('/tickets?q=PRIVATE',21)).pagination.total,0);
 for(const path of ['', '/attachment','/comments','/history'])assert.equal((await request('/tickets/'+unrelated.id+path,21)).status,403);
 for(const action of ['acknowledge','start','complete','close','reopen','assign'])assert.equal((await request('/tickets/'+unrelated.id+'/'+action,21,'POST',{note:'Forbidden',assigned_to:21,reason:'Forbidden'})).status,403);
 assert.equal((await request('/tickets/'+unrelated.id+'/comments',21,'POST',{body:'Forbidden'})).status,403);
 assert.equal((await request('/tickets/'+project.id,21,'DELETE',{confirm:true,reason:'Forbidden'})).status,403);
 for(const path of ['/tickets?include_removed=1','/tickets?queue=admin_triage','/system-categories?manage=1'])assert.equal((await request(path,21)).status,403);
 assert.equal((await request('/system-categories/project-hub',21,'PATCH',{name:'Tamper',active:true,primary_focal_id:21,default_queue:'admin_triage'})).status,403);
 assert.equal((await request('/tickets',21,'POST',{...app.fields,system_category_id:'hr'})).status,403);
 assert.equal((await request('/users',21)).status,403,'System Focal personnel never gain Admin user management');
 const scoped=(await json('/dashboard',21));assert.equal(scoped.scope,'system');assert.equal(Number(scoped.totals.total),2);assert.ok(scoped.register.every(t=>!t.title.includes('PRIVATE')));assert.deepEqual(scoped.byAssignee,[]);
 for(const path of ['/dashboard/urgent-tickets','/dashboard/weekly-completions','/dashboard/performance-trend','/dashboard/report-preview']){
   const r=await request(path,21);assert.equal(r.status,200,path);assert.ok(!(await r.text()).includes('PRIVATE HR RECORD'),path);
 }
 const csv=await request('/tickets/export.csv',21);assert.equal(csv.status,200);assert.ok(!(await csv.text()).includes('PRIVATE HR RECORD'));
 const report=await request('/dashboard/summary.pdf',21);assert.equal(report.status,200);assert.equal(report.headers.get('content-type'),'application/pdf');
 assert.deepEqual(await app.get('SELECT * FROM tickets WHERE id=?',legacy.id),beforeLegacy,'reads/reports never reassign historical tickets');
 assert.deepEqual(await app.get('SELECT * FROM tickets WHERE id=?',unrelated.id),beforeUnrelated);
 assert.equal((await request('/tickets/'+project.id+'/attachment',21)).status,200);
 assert.equal((await json('/tickets/'+legacy.id+'/history',21)).events[0].note,'Preserved history');
 await json('/tickets/'+legacy.id+'/comments',21,'POST',{body:'Project focal remark'},undefined,201);
 for(const action of ['acknowledge','start','complete','close'])await json('/tickets/'+project.id+'/'+action,21,'POST',{note:'Synthetic focal resolution'});
 assert.equal((await json('/tickets/'+project.id,21)).ticket.status,'Closed');
 assert.equal((await json('/notifications',21)).notifications.filter(n=>n.ticket_id===project.id&&n.kind==='assignment').length,1);
 assert.equal((await json('/notifications',2)).notifications.filter(n=>n.ticket_id===project.id&&n.kind==='status').length,4);
 assert.ok((await json('/tickets',1)).tickets.some(t=>t.id===unrelated.id));
 await json('/tickets/'+unrelated.id+'/assign',1,'POST',{assigned_to:null,routing_queue:'admin_triage',reason:'Authorized centralized triage'});
 assert.equal((await request('/tickets/'+unrelated.id+'/assign',1,'POST',{assigned_to:21,reason:'Invalid cross-system assignee'})).status,400);
 // Category edits use the existing configuration route; no global role change.
 await json('/system-categories/hr',1,'PATCH',{name:'HR Management System',active:true,primary_focal_id:22,backup_focal_id:null,default_queue:'admin_triage'});
 assert.equal((await app.get('SELECT ticketing_scope FROM users WHERE id=22')).ticketing_scope,'system_focal');
 await json('/system-categories/hr',1,'PATCH',{name:'HR Management System',active:true,primary_focal_id:null,backup_focal_id:null,default_queue:'admin_triage'});
 assert.equal((await json('/auth/me',22)).user.ticketing_access.mode,'system_focal','removing a mapping never promotes a focal to Super Admin');
 assert.equal((await json('/tickets',22)).pagination.total,0);
 await json('/users/22/role',1,'PATCH',{role:'admin'});
 assert.equal((await json('/auth/me',22)).user.ticketing_access.mode,'super_admin','the Admin role is always the OEBT Super Admin');
 assert.equal((await request('/system-categories?manage=1',22)).status,200);
 await json('/system-categories/hr',1,'PATCH',{name:'HR Management System',active:true,primary_focal_id:22,backup_focal_id:null,default_queue:'admin_triage'});
 assert.equal((await json('/auth/me',22)).user.ticketing_access.mode,'super_admin','a focal mapping never narrows an Admin');
 assert.equal((await app.get('SELECT role FROM users WHERE id=21')).role,'personnel');
});

test('scope migration adds only one permission column, resolves the existing exact-email account and never changes historical ticket assignment', {skip:!postgresAvailable,timeout:30000},async t=>{
 const app=await performanceApp(t),db=await app.pool.connect();
 try{
  // Operate in the private temporary fixture DB. Never use workspace or production URLs.
  await db.query("INSERT INTO users(id,name,email,password_hash,role) VALUES(21,'Existing Isaac','isaac@lenog.com.my','original','admin')");
  await db.query("UPDATE system_categories SET primary_focal_id=1 WHERE id='hr'");
  await db.query('ALTER TABLE users DROP COLUMN ticketing_scope');
  await db.query("UPDATE users SET status='rejected' WHERE id=1");
  const failingBaseline=(await db.query('SELECT id,name,email,password_hash,role,status FROM users ORDER BY id')).rows;
  const attempt=readFileSync(new URL('../schema/tms-system-focal-scope.sql',import.meta.url),'utf8');
  await assert.rejects(db.query(attempt),e=>e.message.includes('OEBT Super Admin is required'));
  await db.query('ROLLBACK');
  assert.deepEqual((await db.query('SELECT id,name,email,password_hash,role,status FROM users ORDER BY id')).rows,failingBaseline);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name='ticketing_scope'")).rows[0].n,0,'unsafe activation rolled back the added permission column');
  await db.query("UPDATE users SET status='active' WHERE id=1");
  const users=(await db.query('SELECT id,name,email,password_hash,role,status FROM users ORDER BY id')).rows;
  const tickets=(await db.query('SELECT * FROM tickets ORDER BY id')).rows;
  const migration=readFileSync(new URL('../schema/tms-system-focal-scope.sql',import.meta.url),'utf8');
  await db.query(migration);await db.query(migration);
  assert.deepEqual((await db.query('SELECT id,name,email,password_hash,role,status FROM users ORDER BY id')).rows,users);
  assert.deepEqual((await db.query('SELECT * FROM tickets ORDER BY id')).rows,tickets);
  assert.equal((await db.query("SELECT primary_focal_id FROM system_categories WHERE id='project-hub'")).rows[0].primary_focal_id,21);
  assert.equal((await db.query('SELECT ticketing_scope FROM users WHERE id=21')).rows[0].ticketing_scope,'system_focal');
  assert.equal((await db.query('SELECT ticketing_scope FROM users WHERE id=1')).rows[0].ticketing_scope,'super_admin');
  assert.equal((await db.query("SELECT count(*)::int AS n FROM system_category_events WHERE id='project-hub-isaac-scope-v1'")).rows[0].n,1);
  const checks=await db.query(readFileSync(new URL('../ops/tms-system-category-postflight.sql',import.meta.url),'utf8'));
  const readiness=checks.find(result=>result.rows?.[0]?.exactly_one_active_isaac!==undefined).rows[0];
  assert.ok(Object.values(readiness).every(value=>value===true),JSON.stringify(readiness));
 }finally{db.release();}
});

const executable=process.env.TEST_CHROMIUM_PATH||spawnSync('which',['chromium'],{encoding:'utf8'}).stdout.trim();
test('mobile/desktop scoped Admin UI shows Project Hub only, retains other modules and hides ticketing Super Admin actions',{skip:!executable,timeout:45000},async t=>{
 const app=await fixture(t),browser=await chromium.launch({executablePath:executable,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
 const errors=[];mkdirSync('generated-artifacts/system-focal-scope',{recursive:true});
 await app.run("INSERT INTO tickets(title,description,created_by,assigned_to,status,system_category_id) VALUES ('Project Hub different creator','Preserved different creator and handler',1,22,'New','project-hub')");
 for(const width of [1440,390]){
  const context=await browser.newContext({viewport:{width,height:1000}});await context.addCookies([{name:'connect.sid',value:app.cookies[21].slice('connect.sid='.length),url:app.origin}]);
  const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));
  await page.goto(app.origin+'/?view=assigned');await page.locator('.ticket').filter({hasText:'Project Hub historical ticket'}).waitFor();
  assert.equal(await page.locator('.ticket').filter({hasText:'PRIVATE HR RECORD'}).count(),0);
  assert.equal(await page.locator('.routing-reassign,.ticket-actions .danger').count(),0);
  assert.equal(await page.locator('#nav [data-view="system-categories"]').count(),0);
  assert.equal(await page.locator('#nav [data-view="users"]').count(),0,'System Focal personnel have no Admin navigation');
  assert.equal(await page.locator('#nav [data-view="capa-register"]').count(),1);assert.equal(await page.locator('#nav [data-view="uauc-register"]').count(),1);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await page.screenshot({path:`generated-artifacts/system-focal-scope/assigned-${width}.png`,fullPage:true});
  await page.goto(app.origin+'/?view=tickets');await page.locator('.ticket').filter({hasText:'Project Hub historical ticket'}).waitFor();
  assert.equal(await page.locator('#list-title').textContent(),'Project Hub Tickets');
  assert.equal(await page.locator('#page-heading').textContent(),'Project Hub Tickets');
  assert.equal(await page.locator('#nav [data-view="tickets"] .nav-text').textContent(),'Project Hub Tickets');
  assert.equal(await page.locator('#nav [data-view="tickets"]').count(),1,'reuse one existing ticket listing');
  if(width===390)await page.locator('#sidebar-toggle').click();
  assert.equal(await page.locator('#nav [data-view="tickets"]').isVisible(),true);
  await page.locator('#nav [data-view="tickets"]').click();
  if(width===390)assert.equal(await page.locator('#sidebar-toggle').getAttribute('aria-expanded'),'false');
  assert.equal(await page.locator('#page-heading').textContent(),'Project Hub Tickets');
  assert.equal(await page.locator('.ticket').filter({hasText:'Project Hub different creator'}).count(),1);
  assert.equal(await page.locator('.ticket').filter({hasText:'PRIVATE HR RECORD'}).count(),0);
  await page.locator('#ticket-search').fill('different creator');
  await page.waitForFunction(()=>document.querySelectorAll('#tickets .ticket').length===1 && document.querySelector('#tickets').textContent.includes('Project Hub different creator'));
  await page.locator('#ticket-search').fill('');
  await page.locator('.ticket').filter({hasText:'Project Hub historical ticket'}).waitFor();
  await page.locator('#status-filter').selectOption('New');
  await page.locator('#ticket-sort').selectOption('number_asc');
  await page.screenshot({path:`generated-artifacts/system-focal-scope/project-hub-${width}.png`,fullPage:true});
  await page.goto(app.origin+'/?view=submit');await page.locator('#system-category option[value="project-hub"]').waitFor({state:'attached'});
  assert.equal(await page.locator('#system-category option[value="hr"]').count(),0);
  assert.equal(await page.locator('#system-focal-preview').inputValue(),'Select a system category');
  await page.locator('#system-category').selectOption('project-hub');assert.equal(await page.locator('#system-focal-preview').inputValue(),'Existing Isaac');
  await context.close();
 }
 // A live scope change must also evict previously rendered cross-system cards.
 await app.run("INSERT INTO users(id,name,email,password_hash,role,ticketing_scope) VALUES(31,'Synthetic scoped Personnel','scope31@synthetic.invalid','unused','personnel','legacy')");
 const changingCookie=issueFixtureSession(app.db,31,app.secret);
 const context=await browser.newContext({viewport:{width:1440,height:1000}});
 await context.addCookies([{name:'connect.sid',value:changingCookie.slice('connect.sid='.length),url:app.origin}]);
 const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));
 await page.goto(app.origin+'/?view=tickets');await page.locator('.ticket').filter({hasText:'Project Hub historical ticket'}).waitFor();
 await app.json('/system-categories/hr',1,'PATCH',{name:'HR Management System',active:true,primary_focal_id:31,backup_focal_id:null,default_queue:'admin_triage'});
 await page.evaluate(()=>refreshSessionRole());
 await page.locator('.ticket').filter({hasText:'PRIVATE HR RECORD'}).waitFor();
 assert.equal(await page.locator('#nav [data-view="tickets"] .nav-text').textContent(),'My System Tickets');
 assert.equal(await page.locator('.ticket').filter({hasText:'Project Hub historical ticket'}).count(),0,'permission refresh clears old cross-system content');
 assert.equal(await page.locator('.routing-reassign').count(),0);
 // A normal focal mapped to two systems keeps the generic queue and filter.
 await app.json('/system-categories/project-hub',1,'PATCH',{name:'Project Hub',active:true,primary_focal_id:21,backup_focal_id:31,default_queue:'admin_triage'});
 await page.evaluate(()=>refreshSessionRole());
 await page.locator('.ticket').filter({hasText:'Project Hub historical ticket'}).waitFor();
 assert.equal(await page.locator('#nav [data-view="tickets"] .nav-text').textContent(),'My System Tickets');
 assert.equal(await page.locator('#list-title').textContent(),'My System Tickets');
 await page.locator('#system-category-filter').selectOption('hr');
 await page.waitForFunction(()=>!document.querySelector('#tickets').textContent.includes('Project Hub historical ticket'));
 assert.equal(await page.locator('.ticket').filter({hasText:'PRIVATE HR RECORD'}).count(),1);
 await context.close();
 assert.deepEqual(errors,[]);
});

test('missing scope migration permits Admin Triage submission and never restores Isaac cross-system Admin access', {timeout:15000}, async t=>{
 const app=await fixture(t);
 await app.stop();app.db.exec('ALTER TABLE users DROP COLUMN ticketing_scope');await app.start();
 const me=(await app.json('/auth/me',21)).user;
 assert.equal(me.role,'personnel');assert.equal(me.ticketing_access.mode,'system_focal');
 assert.equal((await app.request('/tickets/'+app.unrelated.id,21)).status,403);
 const submission=await app.request('/tickets',2,'POST',app.fields);
 assert.equal(submission.status,201);const submitted=await submission.json();
 assert.equal(submitted.submission_mode,'admin_triage');assert.equal(submitted.ticket.assigned_to,null);
 assert.equal(submitted.ticket.system_category_id,null);
 assert.equal(app.db.pragma('table_info(users)').some(c=>c.name==='ticketing_scope'),false,'startup does not install missing scope schema');
});
