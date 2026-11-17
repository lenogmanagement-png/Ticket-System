import { isSystemFocal, ticketScope } from '../ticketAccess.js';
import { ACTIVE_TICKETS } from '../ticketRetention.js';
import { RESOLUTION_LIMITS, timestamp } from '../ticketResolution.js';
import { malaysiaMonth } from './monthlyCompletions.js';

const DAY = 86400000, OFFSET = 8 * 3600000;
const resolved = status => ['Done', 'Closed'].includes(status);
const completion = event => (event.action === 'complete' && event.to_status === 'Done')
  || (event.action === 'close' && event.to_status === 'Closed' && !resolved(event.from_status));
const localDate = time => new Date(time + OFFSET);
const boundary = (year, month = 0, day = 1) => Date.UTC(year, month, day) - OFFSET;

// Regress only complete, observed periods. Nulls retain their original time spacing.
export function performanceRegression(points, key, higherIsBetter = false) {
  const samples = points.map((p, x) => ({ x, y: p[key], eligible: p.regression_eligible }))
    .filter(p => p.eligible && Number.isFinite(p.y));
  if (samples.length < 3) return null;
  const mx = samples.reduce((n, p) => n + p.x, 0) / samples.length;
  const my = samples.reduce((n, p) => n + p.y, 0) / samples.length;
  const denominator = samples.reduce((n, p) => n + (p.x - mx) ** 2, 0);
  if (!denominator) return null;
  const slope = samples.reduce((n, p) => n + (p.x - mx) * (p.y - my), 0) / denominator;
  const intercept = my - slope * mx;
  const change = slope * (samples.at(-1).x - samples[0].x);
  // Two percentage points for SLA; 5% of the observed mean with a small unit floor otherwise.
  const tolerance = key === 'sla' ? 2 : Math.max(key === 'resolution' ? .25 : 1, Math.abs(my) * .05);
  return { slope, intercept, from: samples[0].x, to: samples.at(-1).x, samples: samples.length,
    classification: Math.abs(change) <= tolerance ? 'Stable' : (change > 0) === higherIsBetter ? 'Improving' : 'Declining', tolerance };
}

export async function ticketPerformance(db, user, query = {}, now = Date.now(), reportSource = null) {
  const defaults = malaysiaMonth(new Date(now));
  const fail = message => { throw Object.assign(new Error(message), { status: 400 }); };
  if (Object.keys(query).some(k => !['month', 'year', 'group'].includes(k))) fail('Unsupported performance filter.');
  const number = (name, min, max) => {
    if (query[name] === undefined) return defaults[name];
    if (typeof query[name] !== 'string' || !/^\d+$/.test(query[name]) || +query[name] < min || +query[name] > max) fail(`Invalid ${name}.`);
    return +query[name];
  };
  const month = number('month', 1, 12), year = number('year', 1000, 9999), group = query.group ?? 'weekly';
  if (!['weekly', 'monthly', 'yearly'].includes(group)) fail('Invalid grouping.');
  const own = user.role === 'user' && !isSystemFocal(user);
  const access = ticketScope(user, { report: true }), params = access.params;
  const scope = `${ACTIVE_TICKETS} AND ${access.clause}`;
  const rows = reportSource?.tickets ?? await db.prepare(`SELECT t.id, t.created_at, t.completed_at, t.status, t.priority FROM tickets t WHERE ${scope}`).all(...params);
  const events = reportSource?.events ?? await db.prepare(`SELECT e.id, e.ticket_id, e.action, e.from_status, e.to_status, e.created_at
    FROM ticket_events e JOIN tickets t ON t.id = e.ticket_id WHERE ${scope} ORDER BY e.created_at, e.id`).all(...params);
  const byTicket = new Map();
  for (const event of events) {
    const time = timestamp(event.created_at);
    if (time === null || time > now || !(completion(event) || event.action === 'reopen')) continue;
    if (!byTicket.has(event.ticket_id)) byTicket.set(event.ticket_id, []);
    byTicket.get(event.ticket_id).push({ ...event, time });
  }
  let excluded = 0;
  const tickets = rows.flatMap(row => {
    const created = timestamp(row.created_at);
    if (created === null || created > now) { excluded++; return []; }
    const history = (byTicket.get(row.id) || []).filter(e => e.time >= created).sort((a,b) => a.time-b.time || a.id-b.id);
    const latest = history.at(-1);
    // A legacy estimated resolution or missing reopen history cannot establish past stock.
    let verified = resolved(row.status)
      ? latest && completion(latest) && latest.time === timestamp(row.completed_at)
      : !latest || latest.action === 'reopen';
    let wasResolved = false;
    for (const event of history) {
      // Missing cycle boundaries cannot establish a reliable historical backlog.
      if (event.action === 'reopen' ? !wasResolved || !resolved(event.from_status) || resolved(event.to_status) : wasResolved) verified = false;
      wasResolved = completion(event);
    }
    if (!verified) excluded++;
    return [{ ...row, created, history, verified, deadline: RESOLUTION_LIMITS[row.priority] ? created + RESOLUTION_LIMITS[row.priority] * DAY : null }];
  });
  const first = tickets.reduce((earliest, ticket) => earliest === null ? ticket.created : Math.min(earliest, ticket.created), null);
  const points = [];
  const add = (start, end, label) => {
    if (start > now) return;
    const until = Math.min(end, now + 1), partial = end > now;
    const p = { label, start: new Date(start).toISOString(), end: new Date(end).toISOString(), partial,
      regression_eligible: !partial && first !== null && start >= first,
      created: 0, completed: 0, resolution: null, overdue: 0, backlog: 0, sla: null };
    const durations = [], sla = [];
    for (const ticket of tickets) {
      if (ticket.created >= until) continue;
      if (ticket.created >= start) p.created++;
      if (!ticket.verified) continue;
      const history = ticket.history.filter(e => e.time < until);
      const finished = history.filter(e => completion(e) && e.time >= start).at(-1);
      if (finished) {
        p.completed++;
        durations.push((finished.time - ticket.created) / DAY);
        if (ticket.deadline !== null) sla.push(finished.time <= ticket.deadline);
      }
      if (!history.length || !resolved(history.at(-1).to_status)) {
        p.backlog++;
        if (ticket.deadline !== null && ticket.deadline < until - 1) p.overdue++;
      }
    }
    p.resolution = durations.length ? durations.reduce((a,b) => a+b, 0) / durations.length : null;
    p.sla = sla.length ? sla.filter(Boolean).length / sla.length * 100 : null;
    points.push(p);
  };
  if (group === 'weekly') {
    const end = boundary(year, month), start = boundary(year, month - 1);
    let cursor = start;
    while (cursor < end) {
      const day = localDate(cursor).getUTCDay(), next = Math.min(end, cursor + (reportSource ? 7 : (7 - ((day + 6) % 7))) * DAY);
      add(cursor, next, `${localDate(cursor).getUTCDate()}–${localDate(next - 1).getUTCDate()} ${localDate(cursor).toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' })}`);
      // Clipped weeks are visible but excluded from regression to avoid unequal exposure.
      if (points.at(-1)?.start === new Date(cursor).toISOString() && next - cursor !== 7 * DAY) points.at(-1).regression_eligible = false;
      cursor = next;
    }
  } else if (reportSource) {
    add(boundary(year, month - 1), boundary(year, month), new Date(Date.UTC(year,month-1,1)).toLocaleString('en-GB',{month:'short',year:'numeric',timeZone:'UTC'}));
  } else if (group === 'monthly') {
    for (let m = 0; m < 12; m++) add(boundary(year,m), boundary(year,m+1), new Date(Date.UTC(year,m,1)).toLocaleString('en-GB',{month:'short',timeZone:'UTC'}));
  } else {
    for (let y = Math.max(1000, year - 9); y <= year; y++) add(boundary(y), boundary(y+1), String(y));
  }
  const regressions = {};
  for (const key of ['completed', 'resolution', 'overdue', 'backlog', 'sla']) regressions[key] = performanceRegression(points, key, key === 'sla');
  return { group, month, year, timeZone: 'Asia/Kuching', points, regressions, excluded,
    available_years: [...new Set([defaults.year, ...tickets.map(t => localDate(t.created).getUTCFullYear()), ...events.flatMap(e => { const time = timestamp(e.created_at); return time !== null && time <= now ? [localDate(time).getUTCFullYear()] : []; })])].sort((a,b) => b-a) };
}
