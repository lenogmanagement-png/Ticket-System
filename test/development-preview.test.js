import test from 'node:test';
import assert from 'node:assert/strict';
import { developmentPreviewConfig } from '../src/developmentPreview.js';
import { PUBLISHED_SSO_CALLBACK } from '../src/ssoDeployment.js';
import { mkdtempSync, mkdirSync, cpSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chromium } from 'playwright-core';
import Database from 'better-sqlite3';
import { freePort, startMockLenog } from './mockLenog.js';
import { isolatedTestEnvironment } from './isolatedEnvironment.js';
import { png } from './attachmentFixtures.js';

const base = { REPLIT_DEV_DOMAIN: 'preview-fixture.replit.dev', SSO_ISSUER: 'https://production.example/api', SSO_CLIENT_ID: 'production-client', SSO_CLIENT_SECRET: 'production-secret', DATABASE_URL: 'postgresql://production.invalid/private', LENOG_DATABASE_URL: 'postgresql://production.invalid/other', SESSION_SECRET: 'production-session-key', NODE_TLS_REJECT_UNAUTHORIZED: '0' };
test('development config pins the callback and isolates data, identity, session and TLS settings', () => {
  const config = developmentPreviewConfig(base, '/tmp/preview-fixture');
  assert.equal(config.origin, 'https://preview-fixture.replit.dev');
  assert.equal(config.callback, config.origin + '/api/auth/lenog/callback');
  assert.equal(config.configured, false);
  assert.equal(config.environment.DATABASE_PATH, '/tmp/preview-fixture/data/development/ticketing.db');
  for (const key of ['DATABASE_URL','LENOG_DATABASE_URL','SSO_CLIENT_ID','SSO_CLIENT_SECRET','SESSION_SECRET','NODE_TLS_REJECT_UNAUTHORIZED']) assert.equal(config.environment[key], undefined, key);
  assert.equal(config.environment.PORT, '5000');
  const registered = developmentPreviewConfig({ ...base, DEV_SSO_ISSUER: 'https://staging.example/api', DEV_SSO_CLIENT_ID: 'staging-client', DEV_SSO_CLIENT_SECRET: 'staging-secret' }, '/tmp/preview-fixture');
  assert.equal(registered.configured, true);
  assert.equal(registered.environment.SSO_REDIRECT_URI, config.callback);
  assert.equal(registered.environment.SSO_CLIENT_ID, 'staging-client');
  assert.equal(registered.environment.LOS_PORTAL_URL, 'https://staging.example');
  assert.ok(!Object.values(registered.environment).includes('production-secret'));
});
test('development config refuses published runtimes, production clients and unsafe origins', () => {
  for (const production of [{ NODE_ENV: 'production' }, { REPLIT_DEPLOYMENT: '1' }, { REPLIT_DEPLOYMENT: 'true' }]) assert.throws(() => developmentPreviewConfig({ ...base, ...production }, '/tmp/preview-fixture'));
  for (const DEV_APP_ORIGIN of [new URL(PUBLISHED_SSO_CALLBACK).origin, 'http://unsafe.example', 'https://user:pass@preview.example', 'https://preview.example/path', 'https://preview.example/?query=yes']) assert.throws(() => developmentPreviewConfig({ ...base, DEV_APP_ORIGIN }, '/tmp/preview-fixture'));
  const reused = developmentPreviewConfig({ ...base, DEV_SSO_ISSUER: base.SSO_ISSUER, DEV_SSO_CLIENT_ID: base.SSO_CLIENT_ID, DEV_SSO_CLIENT_SECRET: base.SSO_CLIENT_SECRET }, '/tmp/preview-fixture');
  assert.equal(reused.configured, false);
  assert.equal(reused.environment.SSO_CLIENT_SECRET, undefined);
  assert.equal(reused.issues.length, 2);
});

const executablePath = process.env.TEST_CHROMIUM_PATH || spawnSync('which', ['chromium'], { encoding: 'utf8' }).stdout.trim();
test('browser: development launcher fails closed, uses real frontend with OIDC, and preserves isolated tickets/sessions after workflow restart',
 { timeout: 60000, skip: executablePath ? false : 'Chromium required' }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'ticketing-development-'));
  for (const file of ['src','public','server.js','package.json']) cpSync(new URL(`../${file}`,import.meta.url),join(root,file),{recursive:true});
  mkdirSync(join(root,'scripts'));
  cpSync(new URL('../scripts/start-development.js',import.meta.url),join(root,'scripts/start-development.js'));
  symlinkSync(new URL('../node_modules',import.meta.url).pathname,join(root,'node_modules'),'dir');
  const portal = await startMockLenog(root,{clientId:'development-fixture',clientSecret:'development-fixture-secret'});
  const port = await freePort(), origin=`http://127.0.0.1:${port}`;
  let server, db, browser;
  const stop = async () => { if(server && server.exitCode===null){const done=once(server,'exit');server.kill('SIGTERM');await done;} };
  t.after(async()=>{await browser?.close();await stop();db?.close();await portal.close();rmSync(root,{recursive:true,force:true});});
  const start = async (registered=false) => {
    let stderr='';
    server=spawn(process.execPath,[join(root,'scripts/start-development.js')],{cwd:root,env:{...isolatedTestEnvironment(),...base,REPLIT_DEV_DOMAIN:'',DEV_APP_ORIGIN:origin,
      NODE_EXTRA_CA_CERTS:join(root,'tls.crt'),...(registered?{DEV_SSO_ISSUER:portal.issuer,DEV_SSO_CLIENT_ID:'development-fixture',DEV_SSO_CLIENT_SECRET:'development-fixture-secret'}:{})},stdio:['ignore','pipe','pipe']});
    server.stderr.on('data',bytes=>{stderr+=bytes;});
    for(let n=0;n<100;n++){
      if(server.exitCode!==null)throw Error(`Development start failed: ${stderr}`);
      try{const r=await fetch(origin+'/livez');if(r.ok)return;}catch{}
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    throw Error(`Development startup timed out: ${stderr}`);
  };
  await start();
  const setup=await fetch(origin);
  assert.equal(setup.status,200);assert.match(await setup.text(),/separate LOS development registration/);
  assert.equal((await fetch(origin+'/api/tickets')).status,401);
  assert.equal((await (await fetch(origin+'/api/development/config')).json()).configured,false);
  const secretBefore=readFileSync(join(root,'data/development/.session-secret'),'utf8');
  assert.notEqual(secretBefore,base.SESSION_SECRET);
  await stop();await start(true);
  assert.equal(readFileSync(join(root,'data/development/.session-secret'),'utf8'),secretBefore);
  db=new Database(join(root,'data/development/ticketing.db'));
  assert.equal(db.prepare('SELECT count(*) AS n FROM users').get().n,0,'no demo accounts or automatic administrator grants');
  browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']});
  const context=await browser.newContext({ignoreHTTPSErrors:true,viewport:{width:1440,height:900}});
  await context.addCookies([{name:'mock-identity',value:portal.browserIdentity({sub:'development-user',email:'development@fixture.test',name:'Development User',department:'HR'}),domain:'127.0.0.1',path:'/',sameSite:'Lax'}]);
  const page=await context.newPage();const errors=[];const origins=new Set();
  page.on('pageerror',error=>errors.push(error.message));
  page.on('request',request=>{if(request.url().startsWith('http'))origins.add(new URL(request.url()).origin);});
  await page.goto(origin);await page.locator('#app-view:not(.hidden)').waitFor();
  assert.deepEqual([...origins].sort(),[origin,portal.networkOrigin].sort());
  assert.equal((await context.request.get(origin+'/api/users')).status(),403);
  for(const path of ['/css/styles.css','/js/shell.js','/js/app.js','/fonts/InterVariable.woff2']) assert.deepEqual(await (await context.request.get(origin+path)).body(),readFileSync(new URL('../public'+path,import.meta.url)),path);
  await page.locator('#nav [data-view="submit"]').click();
  await page.locator('#ticket-form [name="title"]').fill('Isolated development ticket');
  await page.locator('#ticket-form [name="description"]').fill('Survive workflow restart');
  await page.locator('#ticket-form [name="system_category_id"]').selectOption('general-it');
  await page.locator('#ticket-form [name="category"]').selectOption('System Failure');
  await page.locator('#ticket-form [name="attachment"]').setInputFiles({name:'development.png',mimeType:'image/png',buffer:png});
  const popupPromise=page.waitForEvent('popup');
  const submittedPromise=page.waitForResponse(r=>r.url()===origin+'/api/tickets'&&r.request().method()==='POST');
  await page.locator('#ticket-form button[type="submit"]').click();
  const submitted=await submittedPromise;assert.equal(submitted.status(),201);const id=(await submitted.json()).ticket.id;
  const popup=await popupPromise;await popup.locator('.confirm-ref').waitFor();await popup.close();
  await page.locator('#nav [data-view="mine"]').click();await page.locator('.ticket').waitFor();
  await page.getByRole('button',{name:'Comments (0)',exact:true}).click();
  await page.locator('.comment-form textarea').fill('Development comment');await page.getByRole('button',{name:'Send comment',exact:true}).click();await page.locator('.ticket-comment').waitFor();
  await page.getByRole('button',{name:'Switch to Dark Theme',exact:true}).click();assert.equal(await page.locator('html').getAttribute('data-theme'),'dark');
  for(const width of [1440,390]){await page.setViewportSize({width,height:900});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);}
  await stop();await start(true);
  await page.reload();await page.locator('#app-view:not(.hidden)').waitFor();await page.locator('.ticket').waitFor();
  assert.equal((await context.request.get(origin+'/api/auth/me')).status(),200);
  assert.equal(db.prepare('SELECT title FROM tickets WHERE id=?').get(id).title,'Isolated development ticket');
  assert.equal(db.prepare('SELECT count(*) AS n FROM ticket_comments WHERE ticket_id=?').get(id).n,1);
  assert.deepEqual(await (await context.request.get(origin+`/api/tickets/${id}/attachment`)).body(),png);
  db.prepare("INSERT INTO users(name,email,password_hash,role) VALUES ('Dev Admin','admin@development.test','!sso','admin')").run();
  const adminContext=await browser.newContext({ignoreHTTPSErrors:true});
  await adminContext.addCookies([{name:'mock-identity',value:portal.browserIdentity({sub:'development-admin',email:'admin@development.test',name:'Dev Admin',email_verified:true}),domain:'127.0.0.1',path:'/',sameSite:'Lax'}]);
  const adminPage=await adminContext.newPage();await adminPage.goto(origin);await adminPage.locator('#app-view:not(.hidden)').waitFor();
  assert.equal((await adminContext.request.get(origin+'/api/users')).status(),200);
  for(const action of ['acknowledge','start','complete','close','reopen'])assert.equal((await adminContext.request.post(origin+`/api/tickets/${id}/${action}`,{data:{note:'Development workflow check'}})).status(),200,action);
  const dashboard=await(await adminContext.request.get(origin+'/api/dashboard')).json();
  assert.equal(dashboard.totals.total,db.prepare('SELECT count(*) AS n FROM tickets').get().n);
  assert.equal(db.prepare('SELECT status FROM tickets WHERE id=?').get(id).status,'In Progress');
  assert.deepEqual(errors,[]);
 });
