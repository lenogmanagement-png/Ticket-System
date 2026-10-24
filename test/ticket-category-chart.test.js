import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { capaV2App } from './capaV2Fixture.js';

const executablePath=process.env.TEST_CHROMIUM_PATH||spawnSync('which',['chromium'],{encoding:'utf8'}).stdout.trim();
const snapshot=app=>JSON.stringify(['tickets','ticket_events','ticket_comments','ticket_attachments'].map(table=>app.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
const cookie=(app)=>({name:'connect.sid',value:app.users.owner.cookie.slice('connect.sid='.length),url:app.origin});

test('category donut/table use scoped totals and percentages, escape saved labels, preserve filters and toggle independently', {timeout:90000,skip:!executablePath},async t=>{
  const app=await capaV2App(t),categories=[['Equipment Issue',4],['Resource/Manpower Issue',2],['General',1],['Legacy <img src=x onerror="window.categoryInjected=true">',1]];
  const insert=app.db.prepare('INSERT INTO tickets(title,description,created_by,status,category) VALUES(?,?,?,?,?)');
  for(const [category,count]of categories)for(let i=0;i<count;i++)insert.run('Category fixture '+i,'Safe test',app.users.owner.id,i%2?'Done':'New',category);
  insert.run('Other owner','Restricted',app.users.outsider.id,'New','Other owner category');
  const removed=insert.run('Removed','Retained',app.users.owner.id,'New','Removed category').lastInsertRowid;
  app.db.prepare("INSERT INTO ticket_events(ticket_id,action,to_status,actor_id) VALUES(?,'admin_delete','New',?)").run(removed,app.users.admin.id);
  const before=snapshot(app),browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:1440,height:1000}});await context.addCookies([cookie(app)]);
  const page=await context.newPage(),errors=[],writes=[];page.on('pageerror',e=>errors.push(e.message));
  page.on('request',r=>{if(['POST','PUT','PATCH','DELETE'].includes(r.method())&&!r.url().endsWith('/api/auth/activity'))writes.push(r.url());});
  const live=await(await context.request.get(app.origin+'/api/dashboard')).json();
  const expected=[...live.byCategory].sort((a,b)=>a.category.localeCompare(b.category,'en-GB'));
  assert.equal(live.totals.total,8);assert.equal(expected.length,4);
  await page.goto(app.origin+'/?login=admin&view=dashboard');
  const card=page.locator('#ticket-category-card'),toggle=card.locator('#ticket-category-toggle');
  await card.locator('.status-donut').waitFor();
  assert.equal(await toggle.innerText(),'Table');assert.equal(await toggle.locator('svg').count(),1);
  assert.equal(await card.locator('#ticket-category-table').isVisible(),false);
  assert.equal(await card.locator('.status-total').textContent(),'8');
  assert.equal(await card.locator('.status-legend-item').count(),4);
  for(let i=0;i<expected.length;i++){
    const row=expected[i],legend=card.locator('.status-legend-item').nth(i);
    assert.equal(await legend.locator('span').nth(1).innerText(),row.category);
    assert.equal(await legend.locator('.status-legend-value').innerText(),`${row.total} · ${(row.total/8*100).toFixed(1)}%`);
  }
  const segment=card.locator('.status-segment').first();await segment.focus();
  assert.equal(await page.locator('#tooltip').innerText(),`${expected[0].category}: ${expected[0].total} tickets (${(expected[0].total/8*100).toFixed(1)}%)`);
  await page.keyboard.press('Escape');assert.equal(await page.locator('#tooltip').isVisible(),false);
  assert.equal(await card.locator('img, script').count(),0);assert.equal(await page.evaluate(()=>Boolean(window.categoryInjected)),false);
  const month=await page.locator('#completion-month').inputValue(),year=await page.locator('#completion-year').inputValue();
  const filter=page.waitForResponse(r=>r.url().includes('/api/dashboard?')&&new URL(r.url()).searchParams.get('register_filter')==='open');
  await page.locator('#log-filter [data-filter="open"]').click();await filter;
  const search=page.waitForResponse(r=>r.url().includes('/api/dashboard?')&&new URL(r.url()).searchParams.get('register_q')==='Category fixture 0');
  await page.locator('#log-search').fill('Category fixture 0');await search;
  await page.waitForFunction(()=>document.querySelector('#weekly-chart')?.getAttribute('aria-busy')==='false');
  let requests=0,navigations=0;const listener=r=>{if(r.url().includes('/api/'))requests++;};page.on('request',listener);page.on('framenavigated',()=>navigations++);
  await toggle.focus();await page.keyboard.press('Enter');await page.waitForTimeout(80);
  assert.equal(requests,0);assert.equal(navigations,0);page.off('request',listener);
  assert.equal(await toggle.innerText(),'Chart');assert.equal(await page.locator('#ticket-status-chart').isVisible(),true);
  const rows=card.locator('tbody tr');assert.equal(await rows.count(),expected.length);
  assert.deepEqual(await card.locator('thead th').allTextContents(),['Ticket Category','Ticket Count','Percentage (%)']);
  for(let i=0;i<expected.length;i++){
    assert.equal(await rows.nth(i).locator('th').innerText(),expected[i].category);
    assert.deepEqual(await rows.nth(i).locator('td').allTextContents(),[String(expected[i].total),`${(expected[i].total/8*100).toFixed(1)}%`]);
  }
  assert.deepEqual(await card.locator('tfoot td').allTextContents(),['8','100.0%']);
  assert.equal(await page.locator('#log-search').inputValue(),'Category fixture 0');assert.equal(await page.locator('#log-filter .active').getAttribute('data-filter'),'open');
  assert.equal(await page.locator('#completion-month').inputValue(),month);assert.equal(await page.locator('#completion-year').inputValue(),year);
  const refresh=page.waitForResponse(r=>r.url().includes('/api/dashboard?'));await page.locator('#dash-refresh').click();await refresh;
  assert.equal(await card.locator('#ticket-category-table').isVisible(),true);
  for(const theme of ['light','dark']){
    if(await page.locator('html').getAttribute('data-theme')!==theme)await page.locator('#theme-toggle').click();
    for(const width of [1440,390,320]){
      await page.setViewportSize({width,height:1000});
      for(const view of ['table','chart']){
        if((await card.locator('#ticket-category-table').isVisible())!==(view==='table'))await toggle.click();
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,`${theme}/${width}/${view}`);
        assert.equal(await card.evaluate(el=>el.scrollWidth<=el.clientWidth),true);
      }
    }
  }
  assert.deepEqual(snapshot(app),before);assert.deepEqual(writes,[]);assert.deepEqual(errors,[]);
});

test('category zero/single-category views have correct totals and no invalid donut values', {timeout:60000,skip:!executablePath},async t=>{
  const app=await capaV2App(t),browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
  const context=await browser.newContext();await context.addCookies([cookie(app)]);
  const page=await context.newPage();await page.goto(app.origin+'/?login=admin&view=dashboard');
  const card=page.locator('#ticket-category-card'),toggle=card.locator('#ticket-category-toggle');await card.locator('.status-donut').waitFor();
  assert.equal(await card.locator('.status-total').textContent(),'0');assert.equal(await card.locator('.status-segment').count(),0);
  assert.match(await card.innerText(),/No tickets in your permitted scope/);
  await toggle.click();assert.match(await card.locator('tbody').innerText(),/No tickets/);
  assert.deepEqual(await card.locator('tfoot td').allTextContents(),['0','0.0%']);assert.doesNotMatch(await card.innerHTML(),/NaN|Infinity/);
  app.db.prepare('INSERT INTO tickets(title,description,created_by,category) VALUES(?,?,?,?)').run('Single category','Safe test',app.users.owner.id,'Equipment Issue');
  const refresh=page.waitForResponse(r=>r.url().includes('/api/dashboard?'));await page.locator('#dash-refresh').click();await refresh;
  await page.waitForFunction(()=>document.querySelector('#ticket-category-card tfoot td')?.textContent==='1');
  assert.deepEqual(await card.locator('tbody td').allTextContents(),['1','100.0%']);
  await toggle.click();assert.equal(await card.locator('.status-segment circle').count(),1);assert.equal(await card.locator('.status-legend-value').textContent(),'1 · 100.0%');
});
