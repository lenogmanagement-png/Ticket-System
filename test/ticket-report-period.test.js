import test from 'node:test';
import assert from 'node:assert/strict';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { capaV2App } from './capaV2Fixture.js';
import { ticketReportPreview, ticketSummaryPdf, REPORT_INDICATORS } from '../src/reports/ticketSummary.js';
import { ticketManagementPdf } from '../src/reports/ticketManagementPdf.js';

async function pdfText(bytes) {
  const doc = await getDocument({ data: new Uint8Array(bytes) }).promise;
  try {
    const pages = [];
    for (let i=1;i<=doc.numPages;i++) pages.push((await (await doc.getPage(i)).getTextContent()).items.map(i=>i.str).join('|'));
    return pages.join('\n');
  } finally { await doc.destroy(); }
}

test('selected month is the shared registration scope for every report section, timezone edges, department and PDF', {timeout:120000}, async t => {
  const app = await capaV2App(t);
  const user = { id: app.users.owner.id, role: 'user' }, at = Date.parse('2026-12-10T00:00:00Z');
  const add = (title, created, { department='HR', status='New', end=null, priority='High', owner=user.id, verified=true }={}) => {
    const id = app.db.prepare(`INSERT INTO tickets(title,description,created_by,status,department,priority,category,created_at,completed_at)
      VALUES(?,'Fixture only',?,?,?,?, 'System Failure',?,?)`).run(title,owner,status,department,priority,created,end).lastInsertRowid;
    if (end && verified) app.db.prepare(`INSERT INTO ticket_events(ticket_id,action,from_status,to_status,actor_id,created_at)
      VALUES(?,'complete','In Progress','Done',?,?)`).run(id,app.users.admin.id,end);
    return Number(id);
  };
  add('October carryover completed in November', '2026-10-30 00:00:00', {status:'Done',end:'2026-11-02 00:00:00'});
  add('Before November local boundary', '2026-10-31 15:59:59.999');
  const first = add('November local start', '2026-10-31 16:00:00');
  const done = add('November verified resolution', '2026-11-07 16:00:00', {status:'Done',end:'2026-11-09 16:00:00'});
  const ops = add('November Operations', '2026-11-14T16:00:00Z', {department:'Operations'});
  const legacy = add('November unverified resolution', '2026-11-21 16:00:00', {status:'Done',end:'2026-11-23 16:00:00',verified:false});
  const later = add('November completed in December', '2026-11-28 16:00:00', {status:'Done',end:'2026-12-02 00:00:00'});
  const last = add('November local final millisecond', '2026-11-30 15:59:59.999');
  add('December local start', '2026-11-30 16:00:00');
  add('Other account', '2026-11-05 00:00:00', {owner:app.users.outsider.id,department:'Private department'});
  const removed = add('Removed November record','2026-11-01 00:00:00');
  app.db.prepare("INSERT INTO ticket_events(ticket_id,action,to_status,actor_id) VALUES(?,'admin_delete','New',?)").run(removed,app.users.admin.id);
  const snapshot = () => JSON.stringify(['tickets','ticket_events','users'].map(table=>app.db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()));
  const before = snapshot();
  const filters = {month:'11',year:'2026',group:'weekly',system:'Ticketing'};
  const report = await ticketReportPreview(app.db,user,filters,'period',at);
  assert.deepEqual(report.register.map(t=>t.id).sort((a,b)=>a-b),[first,done,ops,legacy,later,last]);
  assert.equal(report.period,'November 2026');
  assert.deepEqual(report.reportingPeriod,{start:'2026-10-31T16:00:00.000Z',end_exclusive:'2026-11-30T16:00:00.000Z'});
  assert.equal(report.totals.total,6); assert.equal(report.totals.completed,3); assert.equal(report.totals.open,3);
  assert.equal(report.totals.overdue,3); assert.equal(report.totals.near_due,0); assert.equal(report.totals.avg_hours_to_complete,48);
  for (const rows of Object.values(report.distributions)) assert.equal(rows.reduce((sum,r)=>sum+r[1],0),6);
  assert.deepEqual(report.performance.points.map(p=>p.label),['1–7 Nov','8–14 Nov','15–21 Nov','22–28 Nov','29–30 Nov']);
  assert.deepEqual(report.performance.points.map(p=>p.created),[1,1,1,1,2]);
  assert.deepEqual(report.performance.points.map(p=>p.completed),[0,1,0,0,0]);
  assert.deepEqual(report.performance.points.map(p=>p.backlog),[1,1,2,2,4]);
  assert.deepEqual(report.performance.points.map(p=>p.overdue),[1,1,2,2,2]);
  assert.deepEqual(report.completions.weeks.map(w=>[w.start_day,w.end_day,w.completed]),[[1,7,0],[8,14,1],[15,21,0],[22,28,0],[29,30,0]]);
  assert.equal(report.sla.assessed,1);assert.equal(report.sla.average_verified_days,2);
  assert.deepEqual(report.available_departments,['HR','Operations']);
  const monthly = await ticketReportPreview(app.db,user,{...filters,group:'monthly'},'period',at);
  assert.deepEqual(monthly.totals,report.totals);assert.deepEqual(monthly.distributions,report.distributions);assert.deepEqual(monthly.register,report.register);
  assert.equal(monthly.performance.points.length,1);assert.equal(monthly.performance.points[0].created,6);
  const october = await ticketReportPreview(app.db,user,{...filters,month:'10'},'period',at);
  assert.equal(october.totals.total,2);assert.notDeepEqual(october.totals,report.totals);
  const hr = await ticketReportPreview(app.db,user,{...filters,department:'HR'},'period',at);
  assert.equal(hr.totals.total,5);assert.equal(hr.register.every(t=>t.department==='HR'),true);
  assert.equal(hr.performance.points.reduce((sum,p)=>sum+p.created,0),5);
  const allSystems = await ticketReportPreview(app.db,user,{...filters,system:'all'},'period',at);
  assert.deepEqual(allSystems.totals,report.totals);
  await assert.rejects(ticketReportPreview(app.db,user,{...filters,system:'CAPA'},'period',at),{status:400});
  const empty = await ticketReportPreview(app.db,user,{...filters,month:'9'},'period',at);
  for (const key of ['total','completed','open','overdue','near_due']) assert.equal(empty.totals[key],0);
  assert.equal(empty.totals.avg_hours_to_complete,null);assert.equal(empty.register.length,0);
  assert.ok(empty.performance.points.every(p=>p.created===0 && p.completed===0 && p.overdue===0 && p.backlog===0));
  assert.doesNotMatch(await pdfText(await ticketSummaryPdf(app.db,user,{snapshot:empty.snapshot},'period',at)),/NaN|Infinity/);
  // Each PDF indicator must render precisely the preview model, including chart values/tables.
  for (const [indicator,indicator_title] of Object.entries(REPORT_INDICATORS)) {
    const actual = await ticketSummaryPdf(app.db,user,{snapshot:report.snapshot,indicator},'period',at+1000);
    const expected = await ticketManagementPdf({...report,indicator,indicator_title});
    const text = await pdfText(actual);
    assert.equal(text,await pdfText(expected));
    assert.match(text,/November 2026/);assert.doesNotMatch(text,/all time|October carryover|December local start|Other account|Removed November/);
  }
  assert.equal(snapshot(),before,'report generation does not alter business records');
});
