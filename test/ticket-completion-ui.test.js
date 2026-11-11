import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { isolatedApp } from './isolatedApp.js';
import { issueFixtureSession } from './fixtureSession.js';
const executablePath = process.env.TEST_CHROMIUM_PATH || spawnSync('which', ['chromium'], {encoding:'utf8'}).stdout.trim();
async function fixture(t) {
  const app=await isolatedApp(t);
  const admin=app.db.prepare("INSERT INTO users(name,email,password_hash,role) VALUES('Completion admin','completion@fixture.invalid','unused','admin')").run().lastInsertRowid;
  const owner=app.db.prepare("INSERT INTO users(name,email,password_hash,role) VALUES('Requester','completion-owner@fixture.invalid','unused','user')").run().lastInsertRowid;
  const id=app.db.prepare("INSERT INTO tickets(title,description,status,created_by) VALUES('Durable completion fixture','Keep saved information','In Progress',?)").run(owner).lastInsertRowid;
  const cookie=issueFixtureSession(app.db,admin,app.secret);await app.start();return {...app,id,cookie,owner};
}
test('completion shows processing immediately, prevents duplicates, confirms only persistence, keeps remarks/history and opens no tab', {skip:!executablePath,timeout:60000}, async t=>{
  const app=await fixture(t),browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});t.after(()=>browser.close());
  const context=await browser.newContext();await context.addCookies([{name:'connect.sid',value:app.cookie.slice('connect.sid='.length),url:app.origin}]);
  const page=await context.newPage(),errors=[],popups=[];page.on('pageerror',e=>errors.push(e.message));context.on('page',p=>{if(p!==page)popups.push(p);});
  await page.goto(app.origin+`/?view=tickets&ticket=${app.id}`);await page.locator('#selected-ticket .ticket').waitFor();
  await page.getByRole('button',{name:'Mark completed',exact:true}).click();await page.locator('.note-box textarea').fill('Saved completion remarks');
  let release,posts=0;const gate=new Promise(resolve=>release=resolve);
  await page.route(`**/api/tickets/${app.id}/complete`,async route=>{posts++;await gate;await route.continue();});
  await page.locator('.note-confirm').click();await page.getByText('Saving ticket…',{exact:true}).waitFor();
  assert.equal(await page.locator('.note-confirm').isDisabled(),true);
  assert.equal(await page.locator('.note-cancel').isDisabled(),true);
  assert.equal(await page.locator('#selected-ticket .badge').innerText(),'In Progress');
  assert.equal(app.db.prepare('SELECT status FROM tickets WHERE id=?').get(app.id).status,'In Progress');
  await page.locator('.note-confirm').evaluate(button=>{button.dispatchEvent(new MouseEvent('click',{bubbles:true}));button.dispatchEvent(new MouseEvent('click',{bubbles:true}));});
  assert.equal(posts,1);release();
  await page.locator('#selected-ticket .badge.Done').waitFor();await page.getByText(`Ticket #${app.id} saved: Done.`,{exact:false}).waitFor();
  const saved=app.db.prepare('SELECT * FROM tickets WHERE id=?').get(app.id);assert.equal(saved.resolution_note,'Saved completion remarks');assert.ok(saved.completed_at);
  assert.equal(app.db.prepare("SELECT count(*) n FROM ticket_events WHERE ticket_id=? AND action='complete'").get(app.id).n,1);
  assert.equal(popups.length,0);
  await page.reload();await page.locator('#selected-ticket .badge.Done').waitFor();assert.match(await page.locator('#selected-ticket').innerText(),/Saved completion remarks/);
  await page.route(`**/api/tickets/${app.id}/close`,route=>route.fulfill({status:503,json:{error:'Temporary database outage; please retry.'}}));
  await page.getByRole('button',{name:'Close',exact:true}).click();await page.locator('.note-confirm').click();
  await page.getByText('Could not save the ticket. Temporary database outage; please retry.').waitFor();
  assert.equal(await page.locator('.note-confirm').isDisabled(),false);assert.equal(await page.locator('#selected-ticket .badge').innerText(),'Done');
  assert.equal(app.db.prepare('SELECT status FROM tickets WHERE id=?').get(app.id).status,'Done');
  await page.unroute(`**/api/tickets/${app.id}/close`);await page.locator('.note-confirm').click();await page.locator('#selected-ticket .badge.Closed').waitFor();
  assert.equal(app.db.prepare('SELECT resolution_note FROM tickets WHERE id=?').get(app.id).resolution_note,'Saved completion remarks');
  assert.equal(popups.length,0);assert.deepEqual(errors,[]);
});

test('failed audit insert rolls back completion fields; competing completions produce one event; users cannot complete',async t=>{
  const app=await fixture(t);
  const post=(action,cookie=app.cookie)=>fetch(`${app.origin}/api/tickets/${app.id}/${action}`,{method:'POST',headers:{Cookie:cookie,'Content-Type':'application/json'},body:JSON.stringify({note:'Durable resolution'})});
  app.db.exec("CREATE TRIGGER fixture_fail_audit BEFORE INSERT ON ticket_events WHEN NEW.action='complete' BEGIN SELECT RAISE(ABORT, 'fixture audit unavailable'); END");
  assert.equal((await post('complete')).status,500);let ticket=app.db.prepare('SELECT * FROM tickets WHERE id=?').get(app.id);
  assert.equal(ticket.status,'In Progress');assert.equal(ticket.completed_at,null);assert.equal(ticket.resolution_note,null);
  app.db.exec('DROP TRIGGER fixture_fail_audit');
  const own=issueFixtureSession(app.db,app.owner,app.secret);assert.equal((await post('complete',own)).status,403);
  const responses=await Promise.all([post('complete'),post('complete')]);assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
  assert.equal(app.db.prepare("SELECT count(*) n FROM ticket_events WHERE action='complete' AND ticket_id=?").get(app.id).n,1);
  assert.equal(app.db.prepare('SELECT count(*) n FROM tickets').get().n,1);
});
