import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { ACTIVE_TICKETS } from '../ticketRetention.js';
import { ticketResolution, timestamp, malaysiaTime, RESOLUTION_LIMITS } from '../ticketResolution.js';
import { queryText } from '../requestValidation.js';
import { ticketDashboardData } from './ticketDashboardData.js';
import { ticketPerformance } from './ticketPerformance.js';
import { monthlyCompletions, malaysiaMonth } from './monthlyCompletions.js';
import { stableSummary, distribution, reportError } from './snapshot.js';
import { ticketManagementPdf } from './ticketManagementPdf.js';

const signingKey = randomBytes(32), TTL = 15 * 60 * 1000;
export const REPORT_INDICATORS = Object.freeze({ volume: 'Tickets Created vs Completed', resolution: 'Average Resolution Time (days)', overdue: 'Overdue Ticket Trend', backlog: 'Ticket Backlog', sla: 'SLA Compliance Rate (%)' });
const hash = model => createHash('sha256').update(JSON.stringify(model)).digest('base64url');
const signature = (payload, user, session) => createHmac('sha256', signingKey).update(JSON.stringify([payload, user.id, user.role, session])).digest('base64url');
function options(query, now) {
  if (Object.keys(query).some(k => !['month','year','group','register_filter','register_q','indicator'].includes(k))) throw reportError(400, 'Unsupported report filter.');
  const defaults = malaysiaMonth(new Date(now));
  const register_filter = queryText(query.register_filter, 'register_filter', 20) || 'all';
  if (!['all','open','completed'].includes(register_filter)) throw reportError(400, 'Invalid register filter.');
  return { month: query.month ?? String(defaults.month), year: query.year ?? String(defaults.year), group: query.group ?? 'monthly',
    register_filter, register_q: queryText(query.register_q, 'register_q') };
}
function indicator(value = 'volume') {
  if (typeof value !== 'string' || !Object.hasOwn(REPORT_INDICATORS, value)) throw reportError(400, 'Invalid report indicator.');
  return value;
}

// One data model drives both interactive preview and the vector PDF. The signed,
// session-bound receipt allows revalidation without caching private report datasets.
async function build(db, user, filters, at, render, expectedHash) {
  const own = user.role === 'user', params = own ? [user.id] : [];
  const scope = `${ACTIVE_TICKETS}${own ? ' AND t.created_by = ?' : ''}`;
  const read = async () => ({
    tickets: await db.prepare(`SELECT t.id, t.title, t.department, t.location, t.category, t.priority, t.status, t.created_at, t.updated_at, t.completed_at, t.resolution_note, c.name AS created_by_name, a.name AS assigned_to_name, d.name AS completed_by_name
      FROM tickets t JOIN users c ON c.id=t.created_by LEFT JOIN users a ON a.id=t.assigned_to LEFT JOIN users d ON d.id=t.completed_by
      WHERE ${scope} ORDER BY t.id`).all(...params),
    events: await db.prepare(`SELECT e.id, e.ticket_id, e.action, e.from_status, e.to_status, e.created_at
      FROM ticket_events e JOIN tickets t ON t.id=e.ticket_id WHERE ${scope} ORDER BY e.id`).all(...params),
  });
  return stableSummary({ db, user, read, render,
    summarize: async source => {
      const data = await ticketDashboardData(db, user, { register_filter: filters.register_filter, register_q: filters.register_q }, { fullRegister: true, now: at });
      const performance = await ticketPerformance(db, user, { month: filters.month, year: filters.year, group: filters.group }, at);
      const completions = await monthlyCompletions(db, user, { month: filters.month, year: filters.year }, new Date(at));
      const latest = new Map();
      for (const e of source.events) if ((e.action === 'complete' && e.to_status === 'Done') || (e.action === 'close' && e.to_status === 'Closed' && !['Done','Closed'].includes(e.from_status))) {
        const time = timestamp(e.created_at);
        if (time !== null && (!latest.has(e.ticket_id) || time > latest.get(e.ticket_id).time)) latest.set(e.ticket_id, {time, raw:e.created_at});
      }
      const monitors = source.tickets.map(t => ticketResolution({ ...t, completion_event_at: latest.get(t.id)?.raw }, at));
      const completed = monitors.filter(m=>m.resolved), measured = completed.filter(m=>m.elapsed_ms!==null);
      const onTime = measured.filter(m=>m.indicator==='green').length;
      const totals = Object.fromEntries(Object.entries(data.totals).map(([key,value])=>[key,value===null?null:Number(value)]));
      const period = performance.group === 'weekly' ? new Date(Date.UTC(performance.year,performance.month-1,1)).toLocaleString('en-GB',{month:'long',year:'numeric',timeZone:'UTC'})
        : performance.group === 'monthly' ? String(performance.year) : `${Math.max(1000,performance.year-9)}–${performance.year}`;
      const priorityCounts = distribution(source.tickets,'priority');
      const knownPriorities = ['High','Medium','Low'];
      const model = {
        title:'Ticketing Performance Summary', generated_at:new Date(at).toISOString(), scope:own?'Only tickets submitted by your account':'All permitted tickets',
        filters, period, timeZone:'Asia/Kuching', totals,
        distributions: {
          status:data.byStatus.map(r=>[r.status,Number(r.count)]), priority:[...knownPriorities.map(p=>[p,priorityCounts.find(r=>r[0]===p)?.[1]||0]),...priorityCounts.filter(r=>!knownPriorities.includes(r[0]))],
          category:data.byCategory.map(r=>[r.category,Number(r.total)]), department:distribution(source.tickets,'department'),
        },
        completions, performance,
        sla:{limits:RESOLUTION_LIMITS,on_time:onTime,late:measured.length-onTime,assessed:measured.length,unavailable:completed.length-measured.length,
          compliance:measured.length?onTime/measured.length*100:null, average_verified_days:measured.length?measured.reduce((sum,m)=>sum+m.elapsed_days,0)/measured.length:null,
          outstanding_unavailable:monitors.filter(m=>!m.resolved && m.elapsed_ms===null).length},
        register:data.register.map(t=>({id:t.id,title:t.title,department:t.department||'Not recorded',priority:t.priority,status:t.status,
          requested:malaysiaTime(timestamp(t.created_at))||'Unavailable',resolved:['Done','Closed'].includes(t.status) && latest.get(t.id)?.time===timestamp(t.completed_at)
            && timestamp(t.completed_at)>=timestamp(t.created_at) && timestamp(t.completed_at)<=at ? malaysiaTime(timestamp(t.completed_at)) : ['Done','Closed'].includes(t.status)?'Unverified':'—'})),
        notes:[
          'KPIs and distributions: all time in your permitted scope, matching the dashboard. Period selection applies to performance trends; weekly completions use the selected month and year.',
          `Register: ${filters.register_filter}; search: ${filters.register_q||'none'}. These filters apply only to the register. Removed tickets are excluded from all sections.`,
          'Average Resolution Time KPI retains the dashboard’s existing average over recorded completion timestamps. Verified resolution and SLA analytics require genuine completion evidence; older estimated timestamps are excluded there.',
          'Trend regression requires at least three complete observed periods. Partial/clipped periods and missing measurements are excluded; no predictions are made. Historical backlog and overdue use period-end outstanding tickets (now for partial periods).',
          'SLA compliance covers currently resolved tickets with verifiable durations and known priority. High: 5 days; Medium: 10 days; Low: 30 days. Exactly at the deadline is compliant. Near due means the final 20% of the allowed duration.',
          'All displayed dates and reporting boundaries use Asia/Kuching (UTC+8). An asterisk denotes a partial reporting period.',
        ],
      };
      if (expectedHash && hash(model)!==expectedHash) throw reportError(409, 'Report data changed since the preview. Refresh the preview before downloading.');
      return model;
    },
  });
}
export async function ticketReportPreview(db, user, query = {}, session = '', now = Date.now()) {
  const filters = options(query, now); indicator(query.indicator);
  const report = await build(db,user,filters,now,model=>model);
  const payload = Buffer.from(JSON.stringify({filters,at:now,hash:hash(report)})).toString('base64url');
  return { ...report, snapshot:`${payload}.${signature(payload,user,session)}` };
}
export async function ticketSummaryPdf(db, user, query = {}, session = '', now = Date.now()) {
  const selected = indicator(query.indicator);
  let filters, at=now, expected;
  if (query.snapshot !== undefined) {
    if (Object.keys(query).some(k=>!['snapshot','indicator'].includes(k)) || typeof query.snapshot!=='string' || query.snapshot.length>4096) throw reportError(400,'Invalid report snapshot.');
    const [payload,sig,...extra]=query.snapshot.split('.');
    const actual=signature(payload,user,session);
    if (extra.length || !/^[A-Za-z0-9_-]{43}$/.test(sig || '') || sig.length!==actual.length || !timingSafeEqual(Buffer.from(sig),Buffer.from(actual))) throw reportError(403,'This report snapshot belongs to another session or is invalid. Reopen the preview.');
    let receipt;
    try { receipt=JSON.parse(Buffer.from(payload,'base64url').toString()); } catch { throw reportError(400,'Invalid report snapshot.'); }
    if (!Number.isFinite(receipt.at) || now-receipt.at>TTL || receipt.at>now) throw reportError(409,'Report preview expired. Refresh the preview before downloading.');
    at=receipt.at; filters=options(receipt.filters,at); expected=receipt.hash;
  } else filters=options(query,now);
  return build(db,user,filters,at,model=>ticketManagementPdf({...model,indicator:selected,indicator_title:REPORT_INDICATORS[selected]}),expected);
}
