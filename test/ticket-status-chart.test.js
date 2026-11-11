import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { capaV2App } from './capaV2Fixture.js';

const executablePath=process.env.TEST_CHROMIUM_PATH||spawnSync('which',['chromium'],{encoding:'utf8'}).stdout.trim();
const statuses=['New','Acknowledged','In Progress','Done','Closed'];
const snapshot=app=>JSON.stringify(['tickets','ticket_events','ticket_comments','ticket_attachments'].map(table=>app.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
const cookie=(app,actor)=>({name:'connect.sid',value:app.users[actor].cookie.slice('connect.sid='.length),url:app.origin});

test('status donut/table share actual scoped counts, preserve filters, work with keyboard/themes/mobile and never write records', {timeout:90000,skip:!executablePath},async t=>{
  const app=await capaV2App(t),expected=[4,1,2,2,1];
  const insert=app.db.prepare('INSERT INTO tickets(title,description,created_by,status) VALUES(?,?,?,?)');
  statuses.forEach((status,index)=>{for(let i=0;i<expected[index];i++)insert.run(`Status fixture ${index}-${i}`,'Scoped test',app.users.owner.id,status);});
  insert.run('Other account ticket','Restricted',app.users.outsider.id,'New');
  const removed=insert.run('Removed ticket','Retained',app.users.owner.id,'New').lastInsertRowid;
  app.db.prepare("INSERT INTO ticket_events(ticket_id,action,to_status,actor_id) VALUES(?,'admin_delete','New',?)").run(removed,app.users.admin.id);
  const before=snapshot(app),browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:1440,height:1000}});await context.addCookies([cookie(app,'owner')]);
  const page=await context.newPage(),errors=[],writes=[];page.on('pageerror',e=>errors.push(e.message));
  page.on('request',request=>{if(['POST','PUT','PATCH','DELETE'].includes(request.method())&&!request.url().endsWith('/api/auth/activity'))writes.push(request.url());});
  const live=await (await context.request.get(app.origin+'/api/dashboard')).json();
  assert.deepEqual(live.byStatus.map(row=>row.count),expected);assert.equal(live.totals.total,10);
  await page.goto(app.origin+'/?login=admin&view=dashboard');
  const card=page.locator('#ticket-status-card'),toggle=card.locator('#ticket-status-toggle');
  await card.locator('.status-donut').waitFor();
  assert.equal(await card.locator('#ticket-status-chart').isVisible(),true);
  assert.equal(await card.locator('#ticket-status-table').isVisible(),false);
  assert.equal(await toggle.innerText(),'Table');
  assert.equal(await toggle.locator('svg').count(),1);
  assert.equal(await card.locator('.status-legend-item').count(),5);
  assert.equal(await card.locator('.status-total').textContent(),'10');
  for(let i=0;i<5;i++)assert.equal(await card.locator('.status-legend-value').nth(i).textContent(),`${expected[i]} · ${(expected[i]*10).toFixed(1)}%`);
  const segment=card.locator('.status-segment').first();
  // Target the painted arc; a donut segment's bounding-box center can lie in its hole.
  await card.locator('.status-donut').scrollIntoViewIfNeeded();
  const bounds=await card.locator('.status-donut').boundingBox();
  const angle=-Math.PI/2+Math.PI*.4;
  await page.mouse.move(bounds.x+(110+84*Math.cos(angle))*bounds.width/220,bounds.y+(110+84*Math.sin(angle))*bounds.height/220);
  assert.equal(await page.locator('#tooltip').innerText(),'New: 4 tickets (40.0%)');
  await segment.focus();assert.equal(await page.locator('#tooltip').isVisible(),true);
  await page.keyboard.press('Escape');assert.equal(await page.locator('#tooltip').isVisible(),false);
  const filterResponse=page.waitForResponse(r=>r.url().includes('/api/dashboard?')&&new URL(r.url()).searchParams.get('register_filter')==='open');
  await page.locator('#log-filter [data-filter="open"]').click();await filterResponse;
  const searchResponse=page.waitForResponse(r=>r.url().includes('/api/dashboard?')&&new URL(r.url()).searchParams.get('register_q')==='Status fixture 0');
  await page.locator('#log-search').fill('Status fixture 0');await searchResponse;
  // The dashboard starts its dependent chart reads after the register response.
  // Count only requests caused by the toggle, after those reads settle.
  await page.waitForLoadState('networkidle');
  const month=await page.locator('#completion-month').inputValue(),year=await page.locator('#completion-year').inputValue();
  let navigations=0,requests=0;page.on('framenavigated',()=>navigations++);
  const countRequests=request=>{if(request.url().includes('/api/'))requests++;};page.on('request',countRequests);
  await toggle.focus();await page.keyboard.press('Enter');await page.waitForTimeout(80);
  assert.equal(requests,0,'toggle performs no API request');assert.equal(navigations,0,'toggle never reloads the page');page.off('request',countRequests);
  assert.equal(await toggle.innerText(),'Chart');assert.equal(await card.locator('#ticket-status-chart').isVisible(),false);
  const rows=card.locator('tbody tr');assert.equal(await rows.count(),5);
  for(let i=0;i<5;i++){
    assert.equal(await rows.nth(i).locator('th').innerText(),statuses[i]);
    assert.deepEqual(await rows.nth(i).locator('td').allTextContents(),[String(expected[i]),`${(expected[i]*10).toFixed(1)}%`]);
  }
  assert.deepEqual(await card.locator('tfoot td').allTextContents(),['10','100.0%']);
  assert.equal(await page.locator('#log-search').inputValue(),'Status fixture 0');
  assert.equal(await page.locator('#log-filter .active').getAttribute('data-filter'),'open');
  assert.equal(await page.locator('#completion-month').inputValue(),month);assert.equal(await page.locator('#completion-year').inputValue(),year);
  const refresh=page.waitForResponse(r=>r.url().includes('/api/dashboard?'));await page.locator('#dash-refresh').click();await refresh;
  assert.equal(await card.locator('#ticket-status-table').isVisible(),true,'dashboard refresh retains the selected view');
  for(const theme of ['light','dark']){
    if(await page.locator('html').getAttribute('data-theme')!==theme)await page.locator('#theme-toggle').click();
    for(const width of [1440,390,320]){
      await page.setViewportSize({width,height:1000});
      for(const view of ['table','chart']){
        if((await card.locator('#ticket-status-table').isVisible())!==(view==='table'))await toggle.click();
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,`${theme}/${width}/${view}`);
        assert.equal(await card.evaluate(el=>el.scrollWidth<=el.clientWidth),true);
        assert.equal(await card.locator('.status-legend-value').count(),5);
      }
    }
  }
  assert.deepEqual(snapshot(app),before);assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
});

test('empty, single-status and small-slice datasets retain five statuses and readable labels', {timeout:60000,skip:!executablePath},async t=>{
  const app=await capaV2App(t),browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
  const context=await browser.newContext();await context.addCookies([cookie(app,'owner')]);
  const page=await context.newPage();await page.goto(app.origin+'/?login=admin&view=dashboard');
  const card=page.locator('#ticket-status-card'),toggle=card.locator('#ticket-status-toggle');
  await card.locator('.status-donut').waitFor();
  assert.equal(await card.locator('.status-total').textContent(),'0');
  assert.equal(await card.locator('.status-legend-item').count(),5);
  assert.match(await card.innerText(),/No tickets in your permitted scope/);
  assert.equal(await card.locator('.status-segment').count(),0);
  await toggle.click();assert.equal(await card.locator('tbody tr').count(),5);
  assert.deepEqual(await card.locator('tbody td').allTextContents(),Array(5).fill(['0','0.0%']).flat());
  assert.deepEqual(await card.locator('tfoot td').allTextContents(),['0','0.0%']);
  assert.doesNotMatch(await card.innerHTML(),/NaN|Infinity/);
  app.db.prepare('INSERT INTO tickets(title,description,created_by,status) VALUES(?,?,?,?)').run('Single status','Safe fixture',app.users.owner.id,'Closed');
  const refresh=page.waitForResponse(r=>r.url().includes('/api/dashboard?'));await page.locator('#dash-refresh').click();await refresh;
  await page.waitForFunction(()=>document.querySelector('#ticket-status-card tfoot td')?.textContent==='1');
  await toggle.click();
  assert.equal(await card.locator('.status-segment circle').count(),1);
  assert.equal(await card.locator('.status-legend-value').last().textContent(),'1 · 100.0%');
  assert.equal(await card.locator('.status-legend-item').count(),5);
  for(let i=0;i<99;i++)app.db.prepare('INSERT INTO tickets(title,description,created_by,status) VALUES(?,?,?,?)').run('Small slice fixture','Safe fixture',app.users.owner.id,'New');
  const updated=page.waitForResponse(r=>r.url().includes('/api/dashboard?'));await page.locator('#dash-refresh').click();await updated;
  await page.waitForFunction(()=>document.querySelector('#ticket-status-card .status-total')?.textContent==='100');
  assert.equal(await card.locator('.status-segment').count(),2);
  assert.deepEqual(await card.locator('.status-legend-value').allTextContents(),['99 · 99.0%','0 · 0.0%','0 · 0.0%','0 · 0.0%','1 · 1.0%']);
  assert.equal(await card.locator('.status-segment').last().getAttribute('aria-label'),'Closed: 1 tickets (1.0%)');
});
