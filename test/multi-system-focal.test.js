import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { isolatedApp } from './isolatedApp.js';
import { performanceApp, postgresAvailable } from './ticketPerformanceFixture.js';
import { issueFixtureSession, sessionFixture } from './fixtureSession.js';
import { postgresSql } from '../src/postgresSql.js';

async function fixture(t, postgres = false) {
  const app = postgres ? await performanceApp(t) : await isolatedApp(t);
  const run = (sql, ...args) => postgres ? app.pool.query(postgresSql(sql), args) : app.db.prepare(sql).run(...args);
  const all = async sql => postgres ? (await app.pool.query(sql)).rows : app.db.prepare(sql).all();
  if (!postgres) await run("INSERT INTO users(id,name,email,password_hash,role,ticketing_scope) VALUES(1,'Admin','admin@synthetic.invalid','unused','admin','super_admin'),(2,'Employee','employee@synthetic.invalid','unused','user','legacy')");
  else await run("UPDATE users SET ticketing_scope='super_admin' WHERE id=1");
  await run("INSERT INTO users(id,name,email,password_hash,role) VALUES(31,'Multi Focal','multi@synthetic.invalid','unused','user'),(32,'Single Focal','single@synthetic.invalid','unused','user')");
  const cookies = {};
  for (const id of [1,2,31,32]) {
    if (postgres) {
      const session = sessionFixture(id, 'isolated-ticket-performance-secret');
      await run('INSERT INTO sessions(sid,expires,data) VALUES(?,?,?)', session.sid, session.expires, session.data);
      cookies[id] = session.cookie;
    } else cookies[id] = issueFixtureSession(app.db, id, app.secret);
  }
  if (!postgres) await app.start();
  const request = (path, id = 1, method = 'GET', body) => fetch(app.origin + '/api' + path, {
    method, headers: { Cookie: cookies[id], ...(body ? { 'Content-Type':'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
  });
  const json = async (path, id, method, body, status = 200) => {
    const response = await request(path, id, method, body), data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data)); return data;
  };
  return { ...app, run, all, cookies, request, json };
}
const assignments = [{ system_category_id:'hr', kind:'primary' }, { system_category_id:'crm', kind:'primary' }];
for (const postgres of [false,true]) test(`${postgres ? 'PostgreSQL' : 'SQLite'} user directory multi-system assignments preserve roles/history and enforce permissions atomically`, { skip:postgres && !postgresAvailable, timeout:60000 }, async t => {
  const app = await fixture(t, postgres);
  const fields = { title:'Synthetic request', description:'Permission boundary test', department:'HR', category:'Bug Fix', priority:'Medium' };
  const old = (await app.json('/tickets',2,'POST',{...fields,system_category_id:'hr'},201)).ticket;
  const before = await app.all('SELECT * FROM tickets ORDER BY id');
  await app.json('/users/31/systems',1,'PATCH',{assignments,expected:[]});
  assert.deepEqual(await app.all('SELECT * FROM tickets ORDER BY id'),before,'mapping edits never reassign historical tickets');
  let me = (await app.json('/auth/me',31)).user;
  assert.equal(me.role,'user'); assert.equal(me.ticketing_access.mode,'system_focal');
  assert.deepEqual(me.ticketing_access.system_ids,['crm','hr']);
  assert.equal((await app.json('/tickets/'+old.id,31)).ticket.id,old.id,'different creator and historical handler are supported');
  for (const system of ['hr','crm']) {
    const ticket = (await app.json('/tickets',2,'POST',{...fields,system_category_id:system},201)).ticket;
    assert.equal(ticket.assigned_to,31);
    await app.json('/tickets/'+ticket.id+'/acknowledge',31,'POST',{note:'Reviewed'});
    await app.json('/tickets/'+ticket.id+'/start',31,'POST',{note:'Working'});
    await app.json('/tickets/'+ticket.id+'/complete',31,'POST',{note:'Resolved synthetic issue'});
    await app.json('/tickets/'+ticket.id+'/close',31,'POST',{note:'Closed'});
  }
  const early = (await app.json('/tickets',2,'POST',{...fields,system_category_id:'hr'},201)).ticket;
  await app.json('/tickets/'+early.id+'/close',31,'POST',{note:'Admin-like closure within assigned system'});
  const unrelated = (await app.json('/tickets',2,'POST',{...fields,system_category_id:'project-hub'},201)).ticket;
  for (const action of ['', '/comments', '/history', '/attachment']) assert.equal((await app.request('/tickets/'+unrelated.id+action,31)).status,403);
  for (const action of ['acknowledge','start','complete','close','reopen','assign']) assert.equal((await app.request('/tickets/'+unrelated.id+'/'+action,31,'POST',{note:'Forbidden',assigned_to:31,reason:'Forbidden'})).status,403);
  assert.equal((await app.request('/users/32/systems',31,'PATCH',{assignments:[],expected:[]})).status,403);
  assert.equal((await app.request('/users/32/role',31,'PATCH',{role:'admin'})).status,403);
  assert.equal((await app.request('/system-categories/hr',31,'PATCH',{})).status,403);
  // Empty expected set is stale, and an occupied primary slot cannot be stolen.
  assert.equal((await app.request('/users/31/systems',1,'PATCH',{assignments:[],expected:[]})).status,409);
  const events = await app.all('SELECT * FROM system_category_events ORDER BY id');
  assert.equal((await app.request('/users/32/systems',1,'PATCH',{assignments:[{system_category_id:'crm',kind:'backup'},{system_category_id:'hr',kind:'primary'}],expected:[]})).status,409);
  assert.deepEqual(await app.all('SELECT * FROM system_category_events ORDER BY id'),events,'conflict rolls back earlier category and audit writes');
  await app.json('/users/32/systems',1,'PATCH',{assignments:[{system_category_id:'hr',kind:'backup'}],expected:[]});
  assert.deepEqual((await app.json('/auth/me',32)).user.ticketing_access.system_ids,['hr']);
  assert.equal((await app.json('/tickets?system_category=crm',32)).pagination.total,0);
  await app.json('/users/31/systems',1,'PATCH',{assignments:[],expected:assignments});
  me = (await app.json('/auth/me',31)).user;
  assert.equal(me.ticketing_access.mode,'system_focal');assert.deepEqual(me.ticketing_access.system_ids,[]);
  assert.equal((await app.json('/tickets',31)).pagination.total,0);
  assert.equal((await app.json('/auth/me',1)).user.ticketing_access.mode,'super_admin');
  // An older mapped Management account must not regain global access on removal.
  await app.run("UPDATE users SET role='personnel',ticketing_scope='legacy' WHERE id=32");
  await app.json('/users/32/systems',1,'PATCH',{assignments:[],expected:[{system_category_id:'hr',kind:'backup'}]});
  const removed = (await app.json('/auth/me',32)).user;
  assert.equal(removed.role,'personnel');assert.equal(removed.ticketing_access.mode,'system_focal');
  assert.equal((await app.json('/tickets',32)).pagination.total,0);
});

const executable = process.env.TEST_CHROMIUM_PATH || spawnSync('which',['chromium'],{encoding:'utf8'}).stdout.trim();
test('Admin assigns multiple systems in the existing directory; focal uses one queue on desktop and mobile', { skip:!executable, timeout:60000 }, async t => {
  const app = await fixture(t), browser = await chromium.launch({executablePath:executable,headless:true,args:['--no-sandbox']});
  t.after(()=>browser.close());
  mkdirSync('generated-artifacts/multi-system-focal',{recursive:true});
  for (const system of ['hr','crm','project-hub']) await app.json('/tickets',2,'POST',{title:'Synthetic '+system+' request',description:'Created by another employee',department:'HR',category:'Bug Fix',priority:'Medium',system_category_id:system},201);
  for (const width of [1440,390]) {
    const context = await browser.newContext({viewport:{width,height:1000}});
    await context.addCookies([{name:'connect.sid',value:app.cookies[1].slice('connect.sid='.length),url:app.origin}]);
    const page = await context.newPage(), errors = [];page.on('pageerror',e=>errors.push(e.message));
    await page.goto(app.origin+'/?view=users');
    const row = page.locator('.user-row[data-user-id="31"]');await row.waitFor();
    await row.locator('summary').click();
    await row.locator('[data-system-id="hr"]').selectOption('primary');
    await row.locator('[data-system-id="crm"]').selectOption('primary');
    await row.getByRole('button',{name:'Save systems'}).click();
    await page.waitForFunction(()=>document.querySelector('[data-user-id="31"] summary')?.textContent.includes('CRM'));
    await row.locator('summary').click();
    assert.equal(await row.locator('[data-system-id="hr"]').inputValue(),'primary');
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    await page.screenshot({path:`generated-artifacts/multi-system-focal/directory-${width}.png`,fullPage:true});
    await context.clearCookies();
    await context.addCookies([{name:'connect.sid',value:app.cookies[31].slice('connect.sid='.length),url:app.origin}]);
    await page.goto(app.origin+'/?view=assigned');await page.locator('#list-title').filter({hasText:'My System Tickets'}).waitFor();
    await page.locator('.ticket').filter({hasText:'Synthetic hr request'}).waitFor();
    assert.equal(await page.locator('.ticket').filter({hasText:'Synthetic crm request'}).count(),1);
    assert.equal(await page.locator('.ticket').filter({hasText:'Synthetic project-hub request'}).count(),0);
    assert.equal(await page.locator('#nav [data-view="tickets"]').count(),1);
    assert.equal(await page.locator('#nav [data-view="assigned"]').count(),0);
    assert.equal(await page.locator('#nav [data-view="users"],#nav [data-view="system-categories"]').count(),0);
    assert.equal(await page.locator('#nav [data-view="notifications"]').count(),1);
    assert.equal(await page.locator('#system-category-filter option[value="hr"],#system-category-filter option[value="crm"]').count(),2);
    assert.equal(await page.locator('#system-category-filter option[value="project-hub"]').count(),0);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    await page.screenshot({path:`generated-artifacts/multi-system-focal/queue-${width}.png`,fullPage:true});
    assert.deepEqual(errors,[]);await context.close();
  }
});
