import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { capaV2App, fields, isoFields } from './capaV2Fixture.js';
import { generateCapaPdf } from '../src/capa-v2/pdf.js';

const artifacts = new URL('../generated-artifacts/capa-pdf/', import.meta.url);
mkdirSync(artifacts, { recursive: true });
function extract(pdf, name) {
  const path = new URL(name, artifacts);
  writeFileSync(path, pdf);
  return execFileSync('pdftotext', ['-layout', path.pathname, '-'], { encoding: 'utf8' });
}
const snapshot = app => JSON.stringify(app.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
  .filter(({name}) => name !== 'sessions').map(({name}) => [name, app.db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]));
async function download(app, id, actor = 'owner') {
  return fetch(`${app.origin}/api/capa/reports/${id}/pdf`, { headers: actor ? { Cookie: app.users[actor].cookie } : {} });
}
async function create(app, data = {}) {
  const r = await app.request('/reports', { method: 'POST', body: { ...fields, ...data } });
  assert.equal(r.status, 201); return r.body.data;
}
async function mutate(app, record, suffix, body, actor = 'owner', method = 'PATCH') {
  const r = await app.request(`/reports/${record.id}${suffix}`, { actor, method, body: { ...body, version: record.version } });
  assert.ok([200,201].includes(r.status), JSON.stringify(r)); return r.body.data;
}

test('saved CAPA-003 PDF: draft/open/closed, multiple actions, long text, evidence, review/history, authorization and read-only safety', { timeout: 120000 }, async t => {
  const app = await capaV2App(t);
  let draft = await create(app, { draft: true, rootCause: '' });
  const open = await create(app);
  let closed = await create(app, { title: 'CAPA-003 saved report', description: ('Long finding control review with readable wrapping. '.repeat(330)) + 'END_OF_LONG_FINDING' });
  assert.equal(closed.id, 3);
  for (let i = 1; i <= 2; i++) closed = await mutate(app, closed, '/actions', { description: `Verification action ${i}`, assignedTo: app.users.assignee.id, dueDate: fields.dueDate }, 'admin', 'POST');
  for (const action of closed.nativeActions) closed = await mutate(app, closed, `/actions/${action.id}`, {
    status: 'Completed', progress: 100, note: `Completed control ${action.id}`, evidence: `https://evidence.example/inspection-${action.id}`,
  }, 'assignee');
  closed = await mutate(app, closed, '/comments', { body: 'Saved comment — café inspection verified.' }, 'owner', 'POST');
  closed = await mutate(app, closed, '/workflow', { action: 'submitReview' });
  closed = await mutate(app, closed, '/workflow', { action: 'reject', note: 'Independent reviewer requested clarification' }, 'reviewer');
  let response = await download(app, 3), text = extract(Buffer.from(await response.arrayBuffer()), 'CAPA-003_Rejected_Report.pdf');
  assert.match(text.split('Approved By and Date:')[1], /Not recorded/);
  assert.match(text, /Independent reviewer requested clarification/);
  assert.doesNotMatch(text, /Supporting Information/);
  closed = await mutate(app, closed, '/workflow', { action: 'submitReview' });
  text = extract(Buffer.from(await (await download(app, 3)).arrayBuffer()), 'CAPA-003_Pending_Report.pdf');
  assert.doesNotMatch(text, /Supporting Information/);
  // Old decisions are retained in history, but never presented as current approval.
  const reviewSection = text.split('Approved By and Date:')[1];
  assert.match(reviewSection, /Not recorded/);
  closed = await mutate(app, closed, '/workflow', { action: 'approve', note: 'Independent approval recorded' }, 'reviewer');
  closed = await mutate(app, closed, '/workflow', { action: 'close', closureRemarks:'Final controls verified' }, 'reviewer');
  // A distinct TEST DATA fixture; no existing record is relabelled.
  app.db.prepare('INSERT INTO capa_v2_records(capa_no,is_test_data,title,description,capa_type,department,date_issued,due_date,root_cause,created_by) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run('TEST-CAPA-V2-001', 1, 'Test report', fields.description, fields.capaType, fields.department, fields.dateIssued, fields.dueDate, fields.rootCause, app.users.owner.id);
  const before = snapshot(app);
  for (const [record, filename, expected] of [[draft, 'Draft_Report.pdf', 'Draft'], [open, 'Open_Report.pdf', 'Open'], [closed, 'CAPA-003_Report.pdf', 'Closed']]) {
    response = await download(app, record.id);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^application\/pdf/);
    assert.match(response.headers.get('content-disposition'), new RegExp(`CAPA-00${record.id}_Report.pdf`));
    assert.match(response.headers.get('cache-control'), /private, no-store/);
    const bytes = Buffer.from(await response.arrayBuffer()); assert.equal(bytes.subarray(0,5).toString(), '%PDF-');
    text = extract(bytes, filename);
    assert.equal(record.status, expected);
    assert.doesNotMatch(text, /Supporting Information|Relevant Audit History|Saved CAPA Comments|inspection-[12]|Saved comment/);
    assert.match(text, /CORRECTIVE AND PREVENTIVE REPORT/);
    for (const label of ['1. Problem Description','2. Executive Summary','3. Issue Summary','4. Action Summary','Approved By and Date:']) assert.ok(text.includes(label));
    assert.doesNotMatch(text, /CAPA-V2-/);
    assert.match(text, /Page 1 of \d+/);
    if (record.id === 3) {
      for (const value of ['END_OF_LONG_FINDING', 'Verification action 1', 'Verification action 2', 'Independent approval recorded', 'Completed']) assert.ok(text.includes(value), value);
      assert.match(text, /reviewer/);
      const pages = text.split('\f').filter(p => p.trim()); assert.ok(pages.length > 2);
      for (const [i, page] of pages.entries()) assert.ok(page.includes(`Page ${i + 1} of ${pages.length}`));
      // Poppler parses every page; all word boxes remain within the A4 margins.
      const bbox = execFileSync('pdftotext', ['-bbox', new URL(filename, artifacts).pathname, '-'], { encoding:'utf8' });
      for (const match of bbox.matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)"/g)) {
        // The official document-control area extends beyond the body grid.
        const right = Number(match[2]) < 87 ? 570.48 : 516.34;
        assert.ok(Number(match[1]) >= 66.36 && Number(match[3]) <= right, `horizontal clipping: ${match[0]}`);
        assert.ok(Number(match[2]) >= 6 && Number(match[4]) <= 832, `vertical clipping: ${match[0]}`);
      }
    } else {
      assert.ok(text.split('\f').filter(p => p.trim()).length <= 2, 'normal reports have no appendix page');
      const section = text.split('Approved By and Date:')[1];
      assert.match(section, /Not recorded/); assert.doesNotMatch(section, /reviewer/);
    }
  }
  text = extract(Buffer.from(await (await download(app, 4)).arrayBuffer()), 'TEST-CAPA-001_Report.pdf');
  assert.match(text, /TEST DATA — TEST REPORT/);
  assert.doesNotMatch(text, /Supporting Information/);
  assert.ok(text.split('\f').filter(p => p.trim()).length <= 2);
  for (const actor of [null, 'outsider', 'manager']) {
    response = await download(app, 3, actor); assert.equal(response.status, actor ? 404 : 401);
    assert.doesNotMatch(await response.text(), /END_OF_LONG_FINDING|Independent approval/);
  }
  for (const actor of ['assignee', 'admin']) assert.equal((await download(app, 3, actor)).status, 200);
  assert.equal((await download(app, 999999)).status, 404);
  assert.equal((await download(app, 'invalid')).status, 400);
  assert.equal(snapshot(app), before, 'exports must not alter CAPA, audit, Ticketing, attachments or users');
  draft = await mutate(app, draft, '', { ...fields, title: 'Latest saved draft title' });
  text = extract(Buffer.from(await (await download(app, draft.id)).arrayBuffer()), 'Latest_Draft_Report.pdf');
  assert.match(text, /Latest saved draft title/);
});

test('official reports omit supporting information even when saved comments, evidence and audit history are lengthy', async () => {
  const report = { capa_no:'CAPA-V2-000003', title:fields.title, description:fields.description,
    department:fields.department, date_issued:fields.dateIssued, capa_type:fields.capaType,
    root_cause:fields.rootCause, status:'Open', reportFields:isoFields, nativeActions:[], history:[], comments:[] };
  const baseline = extract(await generateCapaPdf(report), 'Without_Appendix.pdf');
  const baselinePages = baseline.split('\f').filter(p => p.trim());
  assert.ok(baselinePages.length <= 2);
  const savedContext = { ...report,
    nativeActions:[],
    comments:Array.from({length:100}, (_,i) => ({author_name:'Employee',body:`APPENDIX_ONLY_COMMENT_${i} `.repeat(100),created_at:'2026-10-22'})),
    history:Array.from({length:100}, (_,i) => ({id:i+1,action:'edit',actor_name:'Employee',note:'APPENDIX_ONLY_HISTORY',created_at:'2026-10-22'})),
  };
  const before = JSON.stringify(savedContext);
  const text = extract(await generateCapaPdf(savedContext), 'Lengthy_Saved_Context.pdf');
  assert.equal(text, baseline, 'saved supporting context must not add PDF rows or pages');
  assert.equal(JSON.stringify(savedContext), before, 'renderer preserves its saved source data');
  assert.doesNotMatch(text, /Supporting Information|APPENDIX_ONLY|Saved version|Last saved|Relevant Audit History/);
  for (const [i,page] of baselinePages.entries()) assert.ok(page.includes(`Page ${i+1} of ${baselinePages.length}`));
});

const executablePath = process.env.CHROMIUM_PATH || spawnSync('which', ['chromium'], { encoding:'utf8' }).stdout.trim();
test('CAPA Details Generate PDF downloads the current saved report beside Back, preserves unsaved edits, and handles denied exports', { timeout:60000, skip:!executablePath }, async t => {
  const app = await capaV2App(t);
  await create(app); await create(app); const record = await create(app, { draft:true });
  const browser = await chromium.launch({ executablePath, headless:true, args:['--no-sandbox'] }); t.after(() => browser.close());
  const context = await browser.newContext({ acceptDownloads:true });
  await context.addCookies([{ name:'connect.sid', value:app.users.owner.cookie.slice('connect.sid='.length), url:app.origin }]);
  const page = await context.newPage(), errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(app.origin + '/?login=admin&view=capa-register');
  await page.locator(`[data-capa-id="${record.id}"]`).getByRole('button', { name:'View report', exact:true }).click();
  const button = page.getByRole('button', { name:'Generate PDF', exact:true });
  await button.waitFor();
  assert.deepEqual(await page.locator('.capa-detail-navigation button').allTextContents(), ['Back to CAPA Register', 'Preview PDF', 'Generate PDF']);
  await page.getByRole('button', { name:'Edit CAPA', exact:true }).click();
  await page.locator('[data-capa-draft="edit"] [name="title"]').fill('UNSAVED_BROWSER_TITLE');
  const before = snapshot(app);
  const downloading = page.waitForEvent('download'); await button.click(); const file = await downloading;
  assert.equal(file.suggestedFilename(), 'CAPA-003_Report.pdf'); assert.equal(await file.failure(), null);
  const text = extract(readFileSync(await file.path()), 'Browser_CAPA-003_Report.pdf');
  assert.ok(text.includes(fields.title)); assert.ok(!text.includes('UNSAVED_BROWSER_TITLE'));
  assert.equal(await page.locator('[data-capa-draft="edit"] [name="title"]').inputValue(), 'UNSAVED_BROWSER_TITLE');
  assert.equal(snapshot(app), before);
  await page.route('**/api/capa/reports/3/pdf', route => route.fulfill({ status:403, contentType:'application/json', body:JSON.stringify({ error:'CAPA export access denied.' }) }));
  await button.click(); await page.getByRole('status').filter({ hasText:'CAPA export access denied.' }).waitFor();
  assert.equal(await button.isEnabled(), true);
  await page.screenshot({ path:new URL('details.png', artifacts).pathname, fullPage:true });
  assert.deepEqual(errors, []);
});

test('PDF refuses mixed versions, retries a stable save, and rechecks visibility after rendering using SELECTs only', async t => {
  const { default:express } = await import('express');
  const { createCapaV2Router } = await import('../src/capa-v2/routes.js');
  for (const scenario of ['changing', 'stable-retry', 'render-change', 'revoked']) {
    let reads = 0;
    const db = { prepare(sql) {
      assert.match(sql, /^SELECT /, 'PDF routes may only SELECT');
      return {
        all:async () => [],
        get:async () => {
          reads++;
          if (scenario === 'revoked' && reads === 3) return undefined;
          const version = scenario === 'changing' ? reads : scenario === 'stable-retry' ? (reads === 1 ? 1 : 2) : scenario === 'render-change' && reads === 3 ? 2 : 1;
          return { ...fields, id:3, capa_no:'CAPA-V2-000003', title:`Saved version ${version}`, status:'Draft', version, creator_name:'Owner', created_by:1, is_test_data:0 };
        },
      };
    } };
    const app = express();
    app.use((req,_res,next) => { req.user = { id:1,role:'user' }; req.session = { userId:1 }; next(); });
    app.use('/api/capa',createCapaV2Router({db}));
    const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/capa/reports/3/pdf`);
      assert.equal(response.status, scenario === 'stable-retry' ? 200 : scenario === 'revoked' ? 404 : 409);
      if (response.ok) assert.match(extract(Buffer.from(await response.arrayBuffer()),'Concurrent_Saved_Report.pdf'), /Saved version 2/);
      else assert.match(response.headers.get('content-type'), /json/);
    } finally { await new Promise(resolve => server.close(resolve)); }
  }
});
