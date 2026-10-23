import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { capaV2App } from './capaV2Fixture.js';
import { urgentTickets } from '../src/reports/urgentTickets.js';
const DAY=86400000;
const snapshot=app=>JSON.stringify(['tickets','ticket_events','ticket_comments','ticket_attachments'].map(table=>app.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
async function fixture(t,{empty=false}={}){
 const app=await capaV2App(t),now=Date.now(),ids={};
 const add=(title,days,{priority='High',status='In Progress',owner=app.users.owner.id,completed=null}={})=>{
  const created=new Date(now-days*DAY).toISOString();
  const id=app.db.prepare('INSERT INTO tickets(title,description,created_by,status,priority,category,created_at,completed_at) VALUES(?,?,?,?,?,?,?,?)').run(title,'Saved urgent ticket description',owner,status,priority,'Facilities',created,completed).lastInsertRowid;
  if(completed)app.db.prepare("INSERT INTO ticket_events(ticket_id,action,from_status,to_status,actor_id,created_at) VALUES(?,'complete','In Progress','Done',?,?)").run(id,owner,completed);
  return id;
 };
 if(!empty){
  ids.first=add('Most overdue authorized ticket',20);
  for(const[days,priority]of[[20,'Medium'],[35,'Low'],[10,'High'],[12,'Medium'],[33,'Low'],[7,'High']])add(`${priority} urgent fixture ${days}`,days,{priority});
  ids.foreign=add('Other owner restricted fixture',60,{owner:app.users.outsider.id});
  ids.late=add('Resolved Late must stay out',20,{status:'Closed',completed:new Date(now-10*DAY).toISOString()});
  ids.green=add('Within deadline',1);ids.yellow=add('Near due',4.5);
  ids.removed=add('Removed must stay out',90);app.db.prepare("INSERT INTO ticket_events(ticket_id,action,to_status,actor_id) VALUES(?,'admin_delete','In Progress',?)").run(ids.removed,app.users.admin.id);
  app.db.prepare("INSERT INTO ticket_comments(ticket_id,author_id,body) VALUES(?,?,'Existing urgent-ticket comment')").run(ids.first,app.users.owner.id);
  const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX6kAAAAASUVORK5CYII=','base64');
  app.db.prepare('INSERT INTO ticket_attachments(ticket_id,name,mime_type,size,data) VALUES(?,?,?,?,?)').run(ids.first,'urgent-fixture.png','image/png',image.length,image);
 }
 const get=(path,actor='owner')=>fetch(app.origin+path,{headers:actor?{Cookie:app.users[actor].cookie}:{}});
 const action=async(id,name)=>{const r=await fetch(`${app.origin}/api/tickets/${id}/${name}`,{method:'POST',headers:{Cookie:app.users.admin.cookie,'Content-Type':'application/json',Origin:app.origin},body:JSON.stringify({note:'Isolated fixture workflow'})});assert.equal(r.status,200);return(await r.json()).ticket;};
 return{...app,ids,get,action};
}

test('urgent endpoint matches shared All Tickets monitoring, exact top five/count, scoped access and SELECT-only preservation',async t=>{
 const app=await fixture(t),before=snapshot(app);
 assert.equal((await app.get('/api/dashboard/urgent-tickets',null)).status,401);
 for(const actor of['owner','admin','manager','outsider']){
  const response=await app.get('/api/dashboard/urgent-tickets',actor);assert.equal(response.status,200);assert.match(response.headers.get('cache-control'),/no-store/);
  const urgent=await response.json(),all=await(await app.get('/api/tickets?monitor=1&resolution=red&sort=urgency&unresolved=1&limit=100',actor)).json();
  assert.equal(urgent.total,all.pagination.total);assert.deepEqual(urgent.tickets.map(t=>t.id),all.tickets.slice(0,5).map(t=>t.id));
  assert.ok(urgent.tickets.every(t=>t.indicator==='red'&&t.overdue_ms>0));assert.ok(!urgent.tickets.some(t=>[app.ids.late,app.ids.green,app.ids.yellow,app.ids.removed].includes(t.id)));
  assert.equal(urgent.system_categories_available,false);assert.ok(urgent.tickets.every(t=>t.system_category===null));
  if(actor==='owner'){assert.equal(urgent.total,7);assert.equal(urgent.tickets[0].id,app.ids.first);assert.ok(!urgent.tickets.some(t=>t.id===app.ids.foreign));}
  if(actor==='admin')assert.equal(urgent.total,8);
 }
 const dashboard=await(await app.get('/api/dashboard','admin')).json();assert.ok(Array.isArray(dashboard.byAssignee),'underlying staff workload data is retained');
 const red=await(await app.get('/api/tickets?monitor=1&resolution=red&sort=urgency&limit=100')).json();assert.ok(red.tickets.some(t=>t.id===app.ids.late),'historical red remains in normal All Tickets');
 assert.equal((await app.get('/api/tickets?ticket_id='+app.ids.foreign)).status,200);assert.equal((await(await app.get('/api/tickets?ticket_id='+app.ids.foreign)).json()).pagination.total,0);
 assert.equal((await app.get('/api/tickets?ticket_id=bad')).status,400);
 assert.equal((await app.get('/api/tickets?unresolved=bad')).status,400);
 assert.equal(snapshot(app),before);
});

test('deadline crossing uses existing exact limits; empty state and unassessable dates are distinguished',async t=>{
 const app=await fixture(t,{empty:true}),created=Date.parse('2026-10-01T00:00:00Z');
 app.db.prepare('INSERT INTO tickets(title,description,created_by,status,priority,created_at) VALUES(?,?,?,?,?,?)').run('Boundary fixture','Safe fixture',app.users.owner.id,'New','High',new Date(created).toISOString());
 const user={id:app.users.owner.id,role:'user'};
 assert.equal((await urgentTickets(app.db,user,created+5*DAY)).total,0);
 const after=await urgentTickets(app.db,user,created+5*DAY+1);assert.equal(after.total,1);assert.equal(after.tickets[0].overdue_ms,1);assert.equal(after.tickets[0].overdue_duration,'0d 00:00:00.001');
 const invalid=app.db.prepare('INSERT INTO tickets(title,description,created_by,status,priority,created_at) VALUES(?,?,?,?,?,?)').run('Unknown date','Safe fixture',app.users.owner.id,'New','High','invalid').lastInsertRowid;
 const data=await urgentTickets(app.db,user,created);assert.equal(data.total,0);assert.equal(data.unassessed_count,1);assert.ok(invalid);
});

const executablePath=spawnSync('which',['chromium'],{encoding:'utf8'}).stdout.trim();
async function browserFor(t,app,actor='owner'){
 const browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
 const context=await browser.newContext({viewport:{width:1440,height:1000}});await context.addCookies([{name:'connect.sid',value:app.users[actor].cookie.slice('connect.sid='.length),url:app.origin}]);
 return{context,page:await context.newPage()};
}
test('dashboard top five, live resolution/reopen refresh, staff View All filtering, existing details/comments and themes/mobile', {timeout:90000,skip:!executablePath},async t=>{
 const app=await fixture(t),{page}=await browserFor(t,app,'admin'),errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.goto(app.origin+'/?login=admin&view=dashboard');await page.locator('.urgent-ticket-link').first().waitFor();
 assert.equal(await page.locator('#workload-card').count(),0);assert.equal(await page.locator('#urgent-tickets-count').textContent(),'8');assert.equal(await page.locator('.urgent-ticket-link').count(),5);
 assert.equal(await page.locator('#urgent-tickets-all').isVisible(),true);
 await app.action(app.ids.foreign,'complete');await page.evaluate(()=>loadDashboard());
 await page.waitForFunction(()=>document.querySelector('#urgent-tickets-count')?.textContent==='7');assert.ok(!(await page.locator('.urgent-ticket-link').allTextContents()).some(t=>t.includes('Other owner')));
 await app.action(app.ids.foreign,'reopen');await page.evaluate(()=>loadDashboard());await page.waitForFunction(()=>document.querySelector('#urgent-tickets-count')?.textContent==='8');
 for(const theme of['light','dark']){
  if(await page.locator('html').getAttribute('data-theme')!==theme)await page.locator('#theme-toggle').click();
  for(const width of[1440,390,320]){await page.setViewportSize({width,height:1000});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);assert.equal(await page.locator('#urgent-tickets-card').evaluate(n=>n.scrollWidth<=n.clientWidth),true);}
 }
 await page.locator('#urgent-tickets-all').click();await page.waitForURL(/view=tickets/);await page.locator('#tickets .ticket').first().waitFor();
 assert.equal(await page.locator('#resolution-filter').inputValue(),'red');assert.equal(await page.locator('#ticket-sort').inputValue(),'urgency');
 assert.equal(await page.locator('#tickets > .ticket').count(),8);assert.ok((await page.locator('#tickets .ticket-top > .badge').allTextContents()).every(s=>!['Done','Closed'].includes(s)));
 assert.ok((await page.locator('#tickets .resolution-indicator').allTextContents()).every(s=>s.includes('RED — Overdue')));
 await page.locator('#ticket-filter-reset').click();await page.waitForFunction(()=>document.querySelector('#ticket-pages')?.textContent.includes('11 tickets'));
 await page.goto(app.origin+'/?login=admin&view=dashboard');await page.locator('.urgent-ticket-link').first().waitFor();
 await page.locator(`.urgent-ticket-link[href*="ticket_id=${app.ids.first}"]`).click();await page.waitForURL(new RegExp('ticket_id='+app.ids.first));
 const card=page.locator('#tickets > .ticket');await card.waitFor();assert.equal(await card.count(),1);assert.equal(await card.getAttribute('data-ticket-id'),String(app.ids.first));
 assert.equal(await card.getByRole('button',{name:'Mark completed',exact:true}).isVisible(),true);
 assert.equal(await card.locator('.attachment-thumbnail').count(),1);assert.match(await card.locator('.attachment-thumbnail').getAttribute('src'),new RegExp(`/tickets/${app.ids.first}/attachment`));
 await card.getByRole('button',{name:'Comments (1)',exact:true}).click();await page.getByText('Existing urgent-ticket comment',{exact:true}).waitFor();
 await card.getByRole('button',{name:'History',exact:true}).click();await card.locator('.history').waitFor({state:'visible'});
 assert.deepEqual(errors,[]);
});

test('ordinary users navigate to their authorized existing list, with scoped unresolved filter and exact ticket focus', {timeout:60000,skip:!executablePath},async t=>{
 const app=await fixture(t),{page}=await browserFor(t,app);
 await page.goto(app.origin+'/?login=admin&view=dashboard');await page.locator('.urgent-ticket-link').first().waitFor();
 assert.equal(await page.locator('#urgent-tickets-count').textContent(),'7');assert.match(await page.locator('#urgent-tickets-all').getAttribute('href'),/view=mine/);
 await page.locator('#urgent-tickets-all').click();await page.locator('#tickets .ticket').first().waitFor();
 assert.equal(await page.locator('#resolution-filter').inputValue(),'red');assert.equal(await page.locator('#ticket-sort').inputValue(),'urgency');assert.equal(await page.locator('#tickets > .ticket').count(),7);
 assert.ok(!(await page.locator('#tickets').textContent()).includes('Other owner restricted'));
 await page.goto(app.origin+'/?login=admin&view=dashboard');await page.locator('.urgent-ticket-link').first().waitFor();await page.locator('.urgent-ticket-link').first().click();await page.locator('#tickets > .ticket').waitFor();
 assert.equal(await page.locator('#tickets > .ticket').count(),1);assert.equal(await page.locator('#tickets > .ticket').getAttribute('data-ticket-id'),String(app.ids.first));
});

test('empty/error/retry states, hidden View All at five or fewer, and no fabricated all-within claim for missing dates', {timeout:60000,skip:!executablePath},async t=>{
 const app=await fixture(t,{empty:true}),{page}=await browserFor(t,app);let fail=true;
 await page.route('**/api/dashboard/urgent-tickets',route=>fail?route.fulfill({status:503,json:{error:'Fixture unavailable'}}):route.continue());
 await page.goto(app.origin+'/?login=admin&view=dashboard');await page.locator('#urgent-tickets-retry').waitFor();
 assert.equal(await page.locator('#urgent-tickets-count').textContent(),'—');assert.match(await page.locator('#urgent-tickets-content').textContent(),/Unable to load/);assert.ok(!(await page.locator('#urgent-tickets-content').textContent()).includes('All outstanding tickets'));
 fail=false;await page.locator('#urgent-tickets-retry').click();await page.waitForFunction(()=>document.querySelector('#urgent-tickets-count')?.textContent==='0');
 assert.equal(await page.locator('#urgent-tickets-content').innerText(),'No urgent tickets. All outstanding tickets are within their resolution deadlines.');assert.equal(await page.locator('#urgent-tickets-all').isVisible(),false);
 app.db.prepare('INSERT INTO tickets(title,description,created_by,created_at) VALUES(?,?,?,?)').run('Unassessable ticket','Safe fixture',app.users.owner.id,'invalid');
 await page.evaluate(()=>loadDashboard());await page.waitForFunction(()=>document.querySelector('#urgent-tickets-content')?.textContent.includes('could not be assessed'));
 assert.ok(!(await page.locator('#urgent-tickets-content').textContent()).includes('All outstanding tickets are within'));
 for(let i=0;i<5;i++)app.db.prepare('INSERT INTO tickets(title,description,created_by,status,priority,created_at) VALUES(?,?,?,?,?,?)').run('Five urgent fixture '+i,'Safe fixture',app.users.owner.id,'New','High',new Date(Date.now()-10*DAY).toISOString());
 await page.evaluate(()=>loadDashboard());await page.waitForFunction(()=>document.querySelector('#urgent-tickets-count')?.textContent==='5');
 assert.equal(await page.locator('.urgent-ticket-link').count(),5);assert.equal(await page.locator('#urgent-tickets-all').isVisible(),false);
});
