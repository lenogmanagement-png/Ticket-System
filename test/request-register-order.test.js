import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { isolatedApp } from './isolatedApp.js';
import { issueFixtureSession } from './fixtureSession.js';

const executablePath = process.env.TEST_CHROMIUM_PATH || spawnSync('which', ['chromium'], { encoding:'utf8' }).stdout.trim();

test('request register sorts numeric IDs descending before pagination and filtering, preserving records and scoped access', async t => {
  const app = await isolatedApp(t);
  const owner = app.db.prepare("INSERT INTO users(name,email,password_hash,role) VALUES('Register owner','register@fixture.test','unused','user')").run().lastInsertRowid;
  const outsider = app.db.prepare("INSERT INTO users(name,email,password_hash,role) VALUES('Other owner','other-register@fixture.test','unused','user')").run().lastInsertRowid;
  const insert = app.db.prepare('INSERT INTO tickets(id,title,description,created_by,status,updated_at) VALUES(?,?,?,?,?,?)');
  for (let id=1; id<=105; id++) insert.run(id, `Ordering ticket ${id}`, 'Preserved fixture', owner, id%2 ? 'New' : 'Done', id<100 ? '2030-01-01 00:00:00' : '2020-01-01 00:00:00');
  insert.run(106, 'Ordering foreign ticket', 'Restricted fixture', outsider, 'New', '2030-01-01 00:00:00');
  app.db.prepare("INSERT INTO ticket_events(ticket_id,action,to_status,actor_id) VALUES(55,'admin_delete','New',?)").run(owner);
  const snapshot = () => JSON.stringify(['tickets','ticket_events'].map(table => app.db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()));
  const before = snapshot(), cookie = issueFixtureSession(app.db,owner,app.secret);
  await app.start();
  for (const filter of ['all','open','completed']) {
    const ids=[]; let pages=1;
    for (let page=1; page<=pages; page++) {
      const query=new URLSearchParams({register_page:String(page),register_filter:filter,register_q:'Ordering'});
      const response=await fetch(`${app.origin}/api/dashboard?${query}`,{headers:{Cookie:cookie}});
      assert.equal(response.status,200); const data=await response.json(); pages=data.pagination.pages;
      ids.push(...data.register.map(row=>row.id));
    }
    const expected=Array.from({length:105},(_,i)=>105-i).filter(id=>id!==55&&(filter==='all'||(filter==='open'?id%2===1:id%2===0)));
    assert.deepEqual(ids,expected,`${filter}: globally descending across all pages`);
  }
  if (executablePath) {
    const browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
    const context=await browser.newContext();await context.addCookies([{name:'connect.sid',value:cookie.slice('connect.sid='.length),url:app.origin}]);
    const page=await context.newPage();await page.goto(app.origin+'/?view=dashboard');
    await page.locator('#completed-log tbody tr').first().waitFor();
    const ids=()=>page.locator('#completed-log tbody tr td:first-child').evaluateAll(nodes=>nodes.map(node=>Number(node.textContent)));
    const first=await ids();assert.equal(first[0],105);assert.ok(first.indexOf(100)<first.indexOf(99));
    assert.deepEqual(first,[...first].sort((a,b)=>b-a));
    await page.locator('#register-pages button').last().click();
    await page.waitForFunction(()=>document.querySelector('#register-pages').textContent.includes('Page 2'));
    const second=await ids();assert.ok(second[0]<first.at(-1));assert.deepEqual(second,[...second].sort((a,b)=>b-a));
    await page.locator('#dash-refresh').click();await page.waitForFunction(()=>document.querySelector('#weekly-chart')?.getAttribute('aria-busy')==='false');
    assert.deepEqual(await ids(),second);
  } else t.diagnostic('Chromium unavailable; API ordering and pagination verified.');
  assert.equal(snapshot(),before);
});
