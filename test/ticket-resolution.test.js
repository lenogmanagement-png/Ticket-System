import test from 'node:test';
import assert from 'node:assert/strict';
import { ticketResolution, monitorTickets, durationText } from '../src/ticketResolution.js';
import { capaV2App } from './capaV2Fixture.js';
import { chromium } from 'playwright-core';
import { spawnSync } from 'node:child_process';
const DAY=86400000,now=Date.parse('2026-10-23T04:00:00Z'),stamp=ms=>new Date(ms).toISOString();
const row=(id,days,priority='High',status='In Progress')=>({id,created_at:stamp(now-days*DAY),priority,status,completed_at:null,completion_event_at:null});

test('5/10/30-day limits and exact 80% / deadline boundaries, with no rounding',()=>{
  for(const [priority,days]of[['High',5],['Medium',10],['Low',30]]){
    const ticket=row(1,0,priority),requested=Date.parse(ticket.created_at);
    for(const[elapsed,indicator]of[[days*DAY*.8-1,'green'],[days*DAY*.8,'yellow'],[days*DAY,'yellow'],[days*DAY+1,'red']]){
      const r=ticketResolution(ticket,requested+elapsed);assert.equal(r.indicator,indicator);assert.equal(r.allowed_days,days);assert.equal(r.elapsed_ms,elapsed);
    }
    for(const[elapsed,label]of[[days*DAY,'Resolved on Time'],[days*DAY+1,'Resolved Late']]){
      const date=stamp(requested+elapsed),r=ticketResolution({...ticket,status:'Done',completed_at:date,completion_event_at:date},requested+elapsed+1);
      assert.equal(r.label,label);assert.equal(r.elapsed_ms,elapsed);
    }
  }
  assert.equal(durationText(5*DAY+1),'5d 00:00:00.001');
  assert.match(ticketResolution(row(1,6),now).requested_at,/MYT \(UTC\+8\)/);
});
test('verified resolution evidence, missing dates/priorities, future dates and reopened records',()=>{
  const ticket=row(1,8),date=stamp(now-2*DAY);
  assert.equal(ticketResolution({...ticket,status:'Closed',completed_at:date,completion_event_at:date},now).label,'Resolved Late');
  assert.equal(ticketResolution({...ticket,status:'Closed',completed_at:date,completion_event_at:null},now).indicator,'unavailable');
  assert.equal(ticketResolution({...ticket,status:'Done',completed_at:date,completion_event_at:stamp(now-DAY)},now).elapsed_days,null);
  for(const bad of [{created_at:null},{created_at:'2026-02-31 00:00:00'},{priority:'Urgent'},{created_at:stamp(now+1)}])assert.equal(ticketResolution({...ticket,...bad},now).indicator,'unavailable');
  const reopened=ticketResolution({...ticket,completed_at:date,completion_event_at:date},now);
  assert.equal(reopened.resolved,false);assert.equal(reopened.label,'Overdue');assert.equal(reopened.elapsed_days,8);assert.equal(reopened.resolved_at,null);
});
test('urgency ranks unresolved overdue duration, yellow deadlines, green, unavailable, then all resolved; ticket IDs sort numerically',()=>{
  const resolved=row(7,20);resolved.status='Done';resolved.completed_at=stamp(now-DAY);resolved.completion_event_at=resolved.completed_at;
  const rows=[row(12,1),row(2,9),row(11,8),row(4,4),row(3,4.5),row(10,0),{...row(5,1),created_at:null},resolved];
  assert.deepEqual(monitorTickets(rows,{},now).map(r=>r.id),[2,11,3,4,12,10,5,7]);
  assert.deepEqual(monitorTickets(rows,{sort:'number_asc'},now).map(r=>r.id),[2,3,4,5,7,10,11,12]);
  assert.deepEqual(monitorTickets(rows,{sort:'number_desc'},now).map(r=>r.id),[12,11,10,7,5,4,3,2]);
  assert.deepEqual(monitorTickets(rows,{resolution:'red'},now).map(r=>r.id),[2,11,7]);
  assert.equal(monitorTickets(rows,{sort:'requested_asc'},now)[0].id,7);assert.equal(monitorTickets(rows,{sort:'requested_desc'},now)[0].id,10);
  assert.throws(()=>monitorTickets(rows,{sort:'injection'},now),{status:400});assert.throws(()=>monitorTickets(rows,{resolution:'invalid'},now),{status:400});
});
async function fixture(t){
 const app=await capaV2App(t),clock=Date.now(),ids={};
 const add=(title,days,{priority='High',status='In Progress',category='General',owner=app.users.owner.id,resolvedDays=null,verified=true}={})=>{
  const created=stamp(clock-days*DAY),completed=resolvedDays===null?null:stamp(clock-resolvedDays*DAY);
  const id=app.db.prepare('INSERT INTO tickets(title,description,created_by,status,priority,category,created_at,completed_at) VALUES(?,?,?,?,?,?,?,?)').run(title,'Monitoring fixture description',owner,status,priority,category,created,completed).lastInsertRowid;
  if(completed&&verified)app.db.prepare("INSERT INTO ticket_events(ticket_id,action,from_status,to_status,actor_id,created_at) VALUES(?,'complete','In Progress','Done',?,?)").run(id,owner,completed);
  return id;
 };
 ids.red=add('Very overdue',20);ids.yellow=add('Near due',4.5);ids.green=add('On track',1);
 ids.late=add('Historical late',12,{status:'Closed',resolvedDays:5});ids.unknown=add('Unverified history',12,{status:'Done',resolvedDays:5,verified:false});
 ids.outsider=add('Other owner',50,{owner:app.users.outsider.id,category:'Other owner category'});
 ids.removed=add('Removed fixture',90);app.db.prepare("INSERT INTO ticket_events(ticket_id,action,to_status,actor_id) VALUES(?,'admin_delete','In Progress',?)").run(ids.removed,app.users.admin.id);
 for(let i=0;i<63;i++)add(`Combined ${i}`,6+i/10,{category:'Facilities'});
 const snapshot=()=>JSON.stringify(['tickets','ticket_events','ticket_comments','ticket_attachments'].map(table=>app.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
 return {...app,ids,snapshot};
}
test('combined filters, global sorting/pagination, actual categories, owner/removed scope, CSV fields and no database writes',async t=>{
 const app=await fixture(t),before=app.snapshot();
 const get=(query='',actor='owner')=>fetch(app.origin+'/api/tickets'+query,{headers:actor?{Cookie:app.users[actor].cookie}:{}});
 assert.equal((await get('?monitor=1',null)).status,401);
 const query='?monitor=1&status=In%20Progress&category=Facilities&resolution=red&q=Combined&sort=urgency&limit=13';
 const first=await(await get(query)).json();assert.equal(first.pagination.total,63);assert.equal(first.pagination.pages,5);
 const all=[];for(let page=1;page<=5;page++)all.push(...(await(await get(query+'&page='+page)).json()).tickets);
 assert.equal(new Set(all.map(t=>t.id)).size,63);assert.ok(all.every(t=>t.category==='Facilities'&&t.status==='In Progress'&&t.resolution_monitor.indicator==='red'));
 assert.deepEqual(all.map(t=>t.id),all.map(t=>t.id).sort((a,b)=>b-a));
 const own=await(await get('?monitor=1&limit=100')).json();assert.ok(!own.tickets.some(t=>t.id===app.ids.outsider||t.id===app.ids.removed));
 assert.deepEqual(own.monitoring.categories,['Facilities','General']);assert.equal(own.monitoring.system_categories_available,true);
 assert.equal(own.tickets[0].id,app.ids.red);assert.equal(own.tickets.find(t=>t.id===app.ids.late).resolution_monitor.label,'Resolved Late');
 assert.equal(own.tickets.find(t=>t.id===app.ids.unknown).resolution_monitor.indicator,'unavailable');
 assert.equal((await get('?monitor=1&include_removed=1')).status,403);
 const admin=await(await get('?monitor=1&include_removed=1&limit=100','admin')).json();assert.equal(admin.tickets[0].id,app.ids.removed);
 for(const q of ['?monitor=1&sort=bad','?monitor=1&resolution=bad'])assert.equal((await get(q)).status,400);
 assert.equal((await(await get('?monitor=1&system_category=hr')).json()).pagination.total,0,'historical tickets are not inferred into system categories');
 const csv=await get('/export.csv'+query);assert.equal(csv.status,200);const text=await csv.text();
 assert.match(text,/Resolution duration \(exact\)/);assert.match(text,/Resolution indicator/);assert.match(text,/RED — Overdue/);
 assert.equal(text.trim().split('\r\n').length,64);assert.ok(!text.includes('Other owner'));
 const legacy=await(await get('/export.csv')).text();assert.ok(!legacy.includes('Resolution duration (exact)'),'existing CSV contract is unchanged without monitoring flags');
 assert.equal(app.snapshot(),before);
});
const executablePath=spawnSync('which',['chromium'],{encoding:'utf8'}).stdout.trim();
test('All Tickets monitoring UI, combined filters/reset, pagination, exact display, draft continuity, error retry, mobile/themes', {timeout:90000,skip:!executablePath},async t=>{
 const app=await fixture(t),before=app.snapshot(),browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
 const context=await browser.newContext({viewport:{width:1440,height:1000}});await context.addCookies([{name:'connect.sid',value:app.users.admin.cookie.slice('connect.sid='.length),url:app.origin}]);
 const page=await context.newPage(),errors=[];page.on('pageerror',e=>errors.push(e.message));await page.goto(app.origin+'/?login=admin&view=tickets');
 await page.locator('.ticket-resolution-monitor').first().waitFor();assert.equal(await page.locator('#ticket-sort').inputValue(),'urgency');
 assert.equal(await page.locator('#tickets > .ticket').first().getAttribute('data-ticket-id'),String(app.ids.outsider));
 assert.equal(await page.locator('#tickets > .ticket').count(),50);assert.match(await page.locator('#ticket-pages').innerText(),/Page 1 of 2/);
 await page.getByRole('button',{name:'Next',exact:true}).click();await page.waitForFunction(()=>document.querySelector('#ticket-pages')?.textContent.includes('Page 2 of 2'));
 const choose=async(selector,value)=>{const response=page.waitForResponse(r=>r.url().includes('/api/tickets?')&&r.status()===200);await page.locator(selector).selectOption(value);await response;await page.waitForFunction(()=>document.querySelector('#tickets')?.getAttribute('aria-busy')==='false');};
 await choose('#category-filter','Facilities');await choose('#status-filter','In Progress');await choose('#resolution-filter','red');
 await page.locator('#ticket-search').fill('Combined');await page.waitForFunction(()=>document.querySelector('#ticket-pages')?.textContent.includes('63 tickets'));
 assert.ok((await page.locator('#tickets > .ticket').allTextContents()).every(x=>x.includes('Facilities')&&x.includes('RED — Overdue')));
 assert.match(await page.locator('#ticket-pages').innerText(),/Page 1 of 2/);
 await choose('#ticket-sort','number_asc');
 const numeric=await page.locator('#tickets > .ticket').evaluateAll(nodes=>nodes.map(n=>Number(n.dataset.ticketId)));assert.deepEqual(numeric,[...numeric].sort((a,b)=>a-b));
 const reset=page.waitForResponse(r=>r.url().includes('/api/tickets?')&&new URL(r.url()).searchParams.get('sort')==='urgency'&&!new URL(r.url()).searchParams.has('category'));
 await page.locator('#ticket-filter-reset').click();await reset;await page.waitForFunction(()=>document.querySelector('#tickets')?.getAttribute('aria-busy')==='false');
 await page.waitForFunction(()=>document.querySelector('#tickets > .ticket')?.dataset.ticketId===String(window.__outsideId),undefined,{timeout:1}).catch(()=>{});
 // Open a workflow note; refreshing with a new sort must retain its editor and text.
 const response=page.waitForResponse(r=>r.url().includes('/api/tickets?'));await page.locator('#status-filter').selectOption('In Progress');await response;
 const ticket=page.locator(`#tickets > .ticket[data-ticket-id="${app.ids.outsider}"]`);await ticket.getByRole('button',{name:'Mark completed',exact:true}).click();
 await ticket.locator('.note-box textarea').fill('Unsaved resolution note');
 await page.evaluate(async()=>{document.querySelector('#ticket-sort').value='number_desc';await loadTickets(true);});
 assert.equal(await page.locator(`.ticket[data-ticket-id="${app.ids.outsider}"] .note-box textarea`).inputValue(),'Unsaved resolution note');
 assert.ok(await page.locator('#ticket-pinned-records').isVisible(),'open context leaving the page is clearly separated from matching results');
 assert.match(await page.locator('#ticket-pinned-records').innerText(),/not included in the result count/);
 await page.route(`**/api/tickets/${app.ids.outsider}`,route=>route.fulfill({status:503,json:{error:'Context temporarily unavailable'}}));
 await page.evaluate(()=>loadTickets(true));
 assert.equal(await page.locator(`.ticket[data-ticket-id="${app.ids.outsider}"] .note-box textarea`).inputValue(),'Unsaved resolution note');
 assert.match(await page.locator('#ticket-list-error').innerText(),/last loaded data and unsaved work are retained/);
 await page.unroute(`**/api/tickets/${app.ids.outsider}`);
 let fail=true;await page.route('**/api/tickets?*',route=>fail?route.fulfill({status:503,json:{error:'Fixture unavailable'}}):route.continue());
 await page.evaluate(()=>loadTickets(true));await page.locator('#ticket-list-error:not(.hidden)').waitFor();assert.match(await page.locator('#ticket-list-error').innerText(),/Unable to refresh tickets/);
 await page.evaluate(()=>loadTickets());assert.equal(await page.locator('#ticket-pages').textContent(),'');assert.match(await page.locator('#tickets').innerText(),/Fixture unavailable/);
 fail=false;await page.locator('#ticket-list-retry').click();await page.locator('#ticket-list-error').waitFor({state:'hidden'});await page.unrouteAll();
 for(const theme of ['light','dark']){
  if(await page.locator('html').getAttribute('data-theme')!==theme)await page.locator('#theme-toggle').click();
  for(const width of[1440,390,320]){await page.setViewportSize({width,height:1000});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);}
 }
 assert.deepEqual(errors,[]);assert.equal(app.snapshot(),before);
});
