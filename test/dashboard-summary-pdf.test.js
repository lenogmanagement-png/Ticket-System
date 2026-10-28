import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { PDFDocument } from 'pdf-lib';
import { chromium } from 'playwright-core';
import { capaV2App } from './capaV2Fixture.js';
import { summaryPdf, reportTimes } from '../src/reports/summaryPdf.js';
import { stableSummary } from '../src/reports/snapshot.js';

const artifacts = new URL('../generated-artifacts/dashboard-summary-pdf/', import.meta.url);
mkdirSync(artifacts, { recursive: true });
function extract(bytes, name) {
  const file = new URL(name, artifacts); writeFileSync(file, bytes);
  return execFileSync('pdftotext', ['-layout', file.pathname, '-'], { encoding: 'utf8' });
}
const headers = (app, actor) => actor ? { Cookie: app.users[actor].cookie } : {};
const get = (app, path, actor = 'owner') => fetch(app.origin + path, { headers: headers(app, actor) });
const records = app => JSON.stringify(app.db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
  .filter(row => row.name !== 'sessions').map(row => [row, app.db.prepare(`SELECT * FROM "${row.name}" ORDER BY rowid`).all()]));
function seed(app) {
  for (let i = 0; i < 65; i++) app.db.prepare('INSERT INTO tickets(title,description,category,priority,department,created_by,status) VALUES (?,?,?,?,?,?,?)')
    .run(`Public fixture ticket ${i}`, 'PRIVATE_DESCRIPTION_NEVER_EXPORTED', 'Improvement Opportunity', i % 2 ? 'High' : 'Medium', 'HR', app.users.owner.id, i % 2 ? 'Done' : 'New');
  app.db.prepare('INSERT INTO tickets(title,description,department,created_by) VALUES (?,?,?,?)')
    .run('RESTRICTED_TICKET_MARKER', 'Restricted details', 'RESTRICTED_DEPARTMENT', app.users.outsider.id);
  let capaIndex = 0;
  const capa = (title, owner, status = 'Open', testData = 0) => app.db.prepare('INSERT INTO capa_v2_records(capa_no,title,description,capa_type,department,date_issued,due_date,status,created_by,is_test_data) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(`CAPA-V2-${String(++capaIndex).padStart(6, '0')}`, title, 'PRIVATE_CAPA_DESCRIPTION', 'Corrective', 'Operation', '2026-01-01', '2026-02-01', status, owner, testData).lastInsertRowid;
  const own = capa('Public CAPA', app.users.owner.id);
  const secret = capa('RESTRICTED_CAPA_MARKER', app.users.outsider.id);
  capa('Closed TEST CAPA', app.users.owner.id, 'Closed', 1);
  const retired = capa('RETIRED_CAPA_MARKER', app.users.owner.id, 'Draft', 1);
  app.db.prepare('INSERT INTO capa_v2_events(capa_id,actor_id,action,before_json,after_json,note) VALUES (?,?,?,?,?,?)')
    .run(retired, app.users.admin.id, 'retire_test', '{}', '{}', 'Fixture retirement');
  const action = (id, who, state = 'Assigned') => app.db.prepare('INSERT INTO capa_v2_actions(capa_id,description,assigned_to,due_date,status,progress,proposal_state,evidence_url) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, 'PRIVATE_ACTION_DESCRIPTION', who, '2026-01-02', 'In Progress', 50, state, 'https://PRIVATE_EVIDENCE.example').lastInsertRowid;
  action(own, app.users.assignee.id);
  const preventive = action(own, app.users.owner.id);
  app.db.prepare('INSERT INTO capa_v2_action_types(action_id,action_type) VALUES (?,?)').run(preventive, 'Preventive');
  action(secret, app.users.owner.id, 'Proposed'); // Backing FK must never grant record access.
  app.db.prepare('INSERT INTO capa_v2_report_details(capa_id,fields_json) VALUES (?,?)').run(own, JSON.stringify({ preventiveRequired: 'YES' }));
  return own;
}

test('dashboard PDFs use authorized records, exact dashboard counts, register filters, full pagination and SELECT-only exports', { timeout: 120000 }, async t => {
  const app = await capaV2App(t), own = seed(app), before = records(app);
  for (const path of ['/api/dashboard/summary.pdf', '/api/capa/dashboard/summary.pdf']) assert.equal((await get(app, path, null)).status, 401);
  for (const path of ['/api/dashboard/summary.pdf?scope=all', '/api/dashboard/summary.pdf?register_filter=invalid', '/api/capa/dashboard/summary.pdf?dataSet=real']) assert.equal((await get(app, path)).status, 400);
  const dashboard = await (await get(app, '/api/dashboard')).json();
  assert.equal(dashboard.totals.total, 65); assert.equal(dashboard.pagination.total, 65); assert.equal(dashboard.register.length, 50);
  let response = await get(app, '/api/dashboard/summary.pdf'); assert.equal(response.status, 200);
  assert.match(response.headers.get('content-disposition'), /attachment/); assert.match(response.headers.get('cache-control'), /no-store/);
  const bytes = Buffer.from(await response.arrayBuffer()), ticket = extract(bytes, 'Ticketing-Safe-Fixture.pdf');
  assert.match(ticket, /Public fixture ticket 64/); assert.match(ticket, /65 matching records/);
  assert.match(ticket, /Total Tickets/); assert.match(ticket, /Outstanding Tickets/);
  assert.doesNotMatch(ticket, /RESTRICTED_|PRIVATE_DESCRIPTION/);
  assert.match(ticket, /Asia\/Kuching \(UTC\+8\)/);
  const pdf = await PDFDocument.load(bytes); assert.ok(pdf.getPageCount() > 3);
  assert.ok(pdf.getPages().some(page => page.getWidth() > page.getHeight()));
  for (let i = 1; i <= pdf.getPageCount(); i++) assert.ok(ticket.includes(`Page ${i} of ${pdf.getPageCount()}`));
  assert.match(Buffer.from(bytes).toString('latin1'), /\/Subtype \/Image/);
  response = await get(app, '/api/dashboard/summary.pdf?register_filter=completed&register_q=Public%20fixture%20ticket%201');
  const filtered = extract(Buffer.from(await response.arrayBuffer()), 'Ticketing-Filtered-Fixture.pdf');
  const matching = await (await get(app, '/api/dashboard?register_filter=completed&register_q=Public%20fixture%20ticket%201')).json();
  assert.match(filtered, new RegExp(`${matching.pagination.total} matching records`));
  const detail = filtered.split('TICKET REGISTER — ALL MATCHING PAGES').slice(1).join('\n');
  assert.doesNotMatch(detail, /Public fixture ticket 0\b/); assert.match(detail, /Public fixture ticket 11/);
  const empty = extract(Buffer.from(await (await get(app, '/api/dashboard/summary.pdf?register_q=NO_MATCH')).arrayBuffer()), 'Ticketing-Empty-Register.pdf');
  assert.match(empty, /No records match/); assert.match(empty, /65 matching records|0 matching records/);
  response = await get(app, '/api/capa/dashboard/summary.pdf'); assert.equal(response.status, 200);
  const capa = extract(Buffer.from(await response.arrayBuffer()), 'CAPA-Safe-Fixture.pdf');
  const capDashboard = await (await get(app, '/api/capa/dashboard')).json(); assert.equal(capDashboard.counts.total, 2);
  assert.match(capa, /Total CAPA reports\s+Open \(excludes Draft and Closed\)\s+2\s+1/s);
  assert.match(capa, /Overdue confirmed actions\s+Unconfirmed proposed actions\s+2\s+0/s);
  assert.match(capa, /Preventive assigned action progress/i); assert.match(capa, /50%/);
  assert.doesNotMatch(capa, /RESTRICTED_|RETIRED_|PRIVATE_/);
  const manager = extract(Buffer.from(await (await get(app, '/api/capa/dashboard/summary.pdf', 'manager')).arrayBuffer()), 'CAPA-No-Access-Records.pdf');
  assert.doesNotMatch(manager, /Public CAPA/); assert.match(manager, /No records match/);
  const assignee = extract(Buffer.from(await (await get(app, '/api/capa/dashboard/summary.pdf', 'assignee')).arrayBuffer()), 'CAPA-Assigned-Scope.pdf');
  assert.match(assignee, /Public CAPA/); assert.doesNotMatch(assignee, /Closed TEST CAPA|RESTRICTED_/);
  assert.equal((await get(app, '/api/tickets/export.csv')).status, 200);
  assert.equal((await get(app, `/api/capa/reports/${own}/pdf`)).status, 200);
  assert.equal(records(app), before, 'Report GETs leave all non-session data and schema unchanged');
});

test('summary pagination handles extremely long cells and UTC/Kuching conversion without overflow', async () => {
  const when = new Date('2026-10-23T20:30:00Z');
  assert.match(reportTimes(when).kuching, /24\/10\/2026, 04:30:00/);
  const bytes = await summaryPdf({ title: 'Long Row Verification', generatedAt: when, scope: 'Safe fixtures', period: 'All time',
    kpis: [['Total', 1]], tables: [{ title: 'Long records', columns: [{ label: 'Record', width: 1 }, { label: 'Long title', width: 2 }],
      rows: [['SAFE', 'Long Unicode café text '.repeat(700) + 'END_OF_LONG_ROW']] }] });
  const content = extract(bytes, 'Long-Row-Fixture.pdf'), pdf = await PDFDocument.load(bytes);
  assert.match(content, /END_OF_LONG_ROW/); assert.ok(pdf.getPageCount() > 4);
  for (let i = 1; i <= pdf.getPageCount(); i++) assert.ok(content.includes(`Page ${i} of ${pdf.getPageCount()}`));
});

test('summary snapshots reject changed records or revoked roles before sending a PDF', async () => {
  const db = { prepare(sql) { assert.match(sql, /^SELECT /); return { get: async () => ({ role: 'user', status: 'active' }) }; } };
  let version = 0;
  await assert.rejects(stableSummary({ db, user: { id: 1, role: 'user' }, read: async () => [version++], summarize: async () => ({}), render: async () => Buffer.from('unsafe') }), e => e.status === 409);
  await assert.rejects(stableSummary({ db, user: { id: 1, role: 'admin' }, read: async () => [], summarize: async () => ({}), render: async () => Buffer.from('unsafe') }), e => e.status === 403);
  let role = 'admin';
  const changingIdentity = { prepare: () => ({ get: async () => ({ role, status: 'active' }) }) };
  await assert.rejects(stableSummary({ db: changingIdentity, user: { id: 1, role: 'admin' }, read: async () => [], summarize: async () => ({}),
    render: async () => { role = 'user'; return Buffer.from('must not be sent'); } }), e => e.status === 403);
});

const executablePath = process.env.TEST_CHROMIUM_PATH || spawnSync('which', ['chromium'], { encoding: 'utf8' }).stdout.trim();
test('ticket export previews before download; CAPA downloads directly; errors, filters and UAUC availability remain intact', { timeout: 90000, skip: !executablePath }, async t => {
  const app = await capaV2App(t); seed(app);
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] }); t.after(() => browser.close());
  const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1440, height: 1000 } });
  await context.addCookies([{ name: 'connect.sid', value: app.users.owner.cookie.slice('connect.sid='.length), url: app.origin }]);
  const page = await context.newPage(), errors = []; page.on('pageerror', e => errors.push(e.message));
  for (const view of ['dashboard', 'capa-dashboard']) {
    await page.goto(`${app.origin}/?login=admin&view=${view}`);
    const button = page.getByRole('button', { name: 'Export PDF', exact: true });
    await page.waitForFunction(() => document.querySelector('.dashboard-page:not(.hidden) .dashboard-export')?.disabled === false);
    const download = page.waitForEvent('download'); await button.click();
    if (view === 'dashboard') { await page.locator('#report-download:not(:disabled)').waitFor(); await page.locator('#report-download').click(); }
    const file = await download; assert.match(file.suggestedFilename(), /Dashboard-Summary\.pdf$/);
    const bytes = readFileSync(await file.path()); assert.ok((await PDFDocument.load(bytes)).getPageCount() > 0);
    if (view === 'dashboard') {
      await page.locator('#report-close').click();
      const openResponse = page.waitForResponse(r => r.url().includes('/api/dashboard?') && new URL(r.url()).searchParams.get('register_filter') === 'open');
      await page.locator('#log-filter [data-filter="open"]').click(); await openResponse;
      const searchResponse = page.waitForResponse(r => r.url().includes('/api/dashboard?') && new URL(r.url()).searchParams.get('register_q') === 'fixture ticket 1');
      await page.locator('#log-search').fill('fixture ticket 1'); await searchResponse;
      const filteredDownload = page.waitForEvent('download'); await button.click();
      await page.locator('#report-download:not(:disabled)').waitFor(); await page.locator('#report-download').click();
      const filteredFile = await filteredDownload;
      const content = extract(readFileSync(await filteredFile.path()), 'Browser-Ticketing-Filtered.pdf');
      assert.match(content, /5 matching records/);
      let release; const gate = new Promise(resolve => { release = resolve; });
      await page.route('**/api/dashboard/summary.pdf*', async route => { await gate; await route.fulfill({ status: 503, json: { error: 'Fixture generation failed' } }); });
      await page.locator('#report-download').click(); await page.getByRole('button', { name: 'Generating PDF…' }).waitFor();
      release(); await page.getByRole('alert').filter({ hasText: 'Fixture generation failed' }).waitFor();
      assert.equal(await page.locator('#report-download').isEnabled(), true); await page.unroute('**/api/dashboard/summary.pdf*');
      const retry = page.waitForEvent('download'); await page.locator('#report-download').click(); await retry; await page.locator('#report-close').click();
      assert.equal(await page.locator('#log-search').inputValue(), 'fixture ticket 1');
      assert.equal(await page.locator('#log-filter .active').getAttribute('data-filter'), 'open');
    }
    if (view === 'capa-dashboard') {
      const marker = await page.evaluate(() => {
        window.pdfRecoveryMarker = crypto.randomUUID(); window.pdfExpiryCalls = 0;
        const expire = TicketContinuity.expire;
        TicketContinuity.expire = (...args) => { window.pdfExpiryCalls++; return expire(...args); };
        return window.pdfRecoveryMarker;
      });
      let requests = 0;
      await page.route('**/api/capa/dashboard/summary.pdf', route => {
        requests++;
        return requests === 1 ? route.fulfill({status:401,json:{error:'Controlled stale access response'}}) : route.continue();
      });
      const recovered = page.waitForEvent('download'); await button.click();
      assert.equal(await (await recovered).failure(), null);
      assert.equal(requests, 2, 'PDF reads retry once through the shared authentication recovery');
      assert.equal(await page.evaluate(() => pdfExpiryCalls), 0, 'a PDF 401 cannot directly assert LOS expiry');
      assert.equal(await page.evaluate(() => pdfRecoveryMarker), marker);
      await page.unroute('**/api/capa/dashboard/summary.pdf');
    }
    for (const theme of ['light', 'dark']) {
      if (await page.locator('html').getAttribute('data-theme') !== theme) await page.locator('#theme-toggle').click();
      for (const width of [1440, 390, 320]) {
        await page.setViewportSize({ width, height: 1000 });
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
        await page.screenshot({ path: new URL(`${view}-${theme}-${width}.png`, artifacts).pathname, fullPage: true, animations: 'disabled' });
      }
    }
  }
  await page.goto(`${app.origin}/?login=admin&view=uauc-dashboard`);
  await page.locator('#information-view:not(.hidden) .dashboard-export-help').waitFor();
  assert.equal(await page.locator('#information-view').getByRole('button', { name: 'Export PDF', exact: true }).isDisabled(), true);
  assert.match(await page.locator('#information-view .dashboard-export-help').innerText(), /no authorized local data integration/);
  assert.deepEqual(errors, []);
});
