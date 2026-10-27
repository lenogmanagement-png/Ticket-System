import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import { officialPdfFonts } from '../src/capa-v2/pdfFonts.js';
import { generateCapaPdf } from '../src/capa-v2/pdf.js';
import { capaV2App, fields, showCapaField } from './capaV2Fixture.js';

const causes = [
  'The offboarding checklist is available but has not been fully implemented or consistently followed.',
  'Lack of accountability or designated personnel responsible for verifying communication access removal.',
  'Inadequate awareness on the importance of digital access control in offboarding.',
];
const rootCause = causes.join('\n');
const snapshot = app => JSON.stringify(app.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name <> 'sessions' ORDER BY name").all()
  .map(({ name }) => [name, app.db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]));

test('exact CAPA-005 offboarding causes fit horizontally but genuinely exceed the original cell height at 9 pt', async t => {
  const master = readFileSync(new URL('../src/capa-v2/template/controlled-master.pdf', import.meta.url));
  const face = officialPdfFonts.body.face, scale = 9 / face.unitsPerEm;
  const measured = causes.map(text => {
    const { glyphs, positions } = face.layout(`- ${text}`);
    const above = Math.max(...glyphs.map((glyph, i) => (glyph.bbox.maxY + positions[i].yOffset) * scale));
    const below = -Math.min(...glyphs.map((glyph, i) => (glyph.bbox.minY + positions[i].yOffset) * scale));
    return { width: positions.reduce((total, p) => total + p.xAdvance, 0) * scale, height: above + below };
  });
  for (const line of measured) assert.ok(line.width < 449, 'each complete cause occupies one line');
  const available = 23.70376953125;
  const inkOnly = measured.reduce((total, line) => total + line.height, 0);
  assert.ok(inkOnly > available, 'even zero spacing cannot fit these glyphs below the unchanged heading');
  t.diagnostic(JSON.stringify({ measured, availableHeight: available, inkOnlyHeight: inkOnly, minimumHeightWithSpacing: inkOnly + 1.2 }));
  const report = { capa_no: 'CAPA-V2-000005', root_cause: rootCause };
  const before = JSON.stringify(report);
  await assert.rejects(generateCapaPdf(report), error => error.code === 'CAPA_CONTINUATION_REQUIRED' && /Root Cause exceeds/.test(error.message));
  assert.equal(JSON.stringify(report), before);
  assert.deepEqual(readFileSync(new URL('../src/capa-v2/template/controlled-master.pdf', import.meta.url)), master);
});

const executablePath = process.env.CHROMIUM_PATH || spawnSync('which', ['chromium'], { encoding: 'utf8' }).stdout.trim();
test('exact CAPA-005 isolated draft: preview/download/print automatically expand and preserve all text and unsaved edits', { timeout: 60000, skip: !executablePath }, async t => {
  const app = await capaV2App(t);
  for (let i = 0; i < 4; i++) assert.equal((await app.request('/reports', { method: 'POST', body: { ...fields, draft: true } })).status, 201);
  const created = await app.request('/reports', { method: 'POST', body: { ...fields, title: 'Isolated offboarding verification', draft: true, rootCause } });
  assert.equal(created.status, 201, JSON.stringify(created));
  const record = created.body.data;
  assert.equal(record.id, 5);
  assert.equal(record.rootCause, rootCause);
  assert.ok(record.permissions.edit);
  const before = snapshot(app);
  const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ acceptDownloads: true });
  await context.addCookies([{ name: 'connect.sid', value: app.users.owner.cookie.slice('connect.sid='.length), url: app.origin }]);
  await context.addInitScript(()=>{window.print=()=>{window.__printCalled=true;};});
  const page = await context.newPage(), errors = [], downloads = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('download', download => downloads.push(download));
  await page.goto(app.origin + '/?login=admin&view=capa-register');
  await page.locator('[data-capa-id="5"]').getByRole('button', { name: 'View report', exact: true }).click();
  await page.getByRole('button', { name: 'Edit CAPA', exact: true }).click();
  const form = page.locator('[data-capa-draft="edit"]');
  await showCapaField(form, 'rootCause');
  assert.equal(await form.locator('[name="rootCause"]').inputValue(), rootCause);
  // Keep edits unsaved while the slower successful preview/print runs across autosave ticks.
  await page.route('**/api/capa/reports/5',route=>route.request().method()==='PATCH'
    ?route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'Autosave paused for isolated PDF verification.'})})
    :route.continue());
  await showCapaField(form, 'title');
  await form.locator('[name="title"]').fill('Unsaved verification edit');
  for (const label of ['PDF Preview', 'Download PDF', 'Print PDF']) {
    const response = page.waitForResponse(response => response.url().endsWith('/api/capa/reports/5/pdf?preview=1'));
    await page.getByRole('button', { name: label, exact: true }).click();
    const result = await response;
    assert.equal(result.status(), 200, label);
    assert.equal(result.headers()['x-capa-document-status'], 'proposed-pending-document-control');
    if(label==='Download PDF'){
      await page.waitForFunction(()=>!document.querySelector('.capa-pdf-preview'));
    }else{
      const preview=page.locator('.capa-pdf-preview');
      await preview.locator('canvas').first().waitFor();
      if(label==='Print PDF')await page.waitForFunction(()=>document.querySelector('.capa-print-frame')?.contentWindow.__printCalled);
      await preview.getByRole('button',{name:'Close Preview',exact:true}).click();
    }
    assert.equal(await form.locator('[name="title"]').inputValue(), 'Unsaved verification edit');
    assert.equal(await form.locator('[name="rootCause"]').inputValue(), rootCause);
  }
  assert.ok(downloads.length <= 1, 'only the requested complete PDF is downloaded');
  assert.deepEqual(errors, []);
  assert.equal(snapshot(app), before, 'all saved fixture business data remains unchanged');
  const saved = (await app.request('/reports/5')).body.data;
  assert.equal(saved.rootCause, rootCause);
  assert.ok(saved.permissions.edit);
});
