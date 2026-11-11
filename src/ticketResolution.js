const DAY = 86400000;
export const RESOLUTION_LIMITS = Object.freeze({ High: 5, Medium: 10, Low: 30 });
export const RESOLUTION_SORTS = ['urgency', 'number_asc', 'number_desc', 'requested_asc', 'requested_desc'];
export function timestamp(value) {
  if (typeof value !== 'string') return null;
  const sql = /^\d{4}-\d{2}-\d{2} (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?$/.test(value);
  const iso = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value);
  if (!sql && !iso) return null;
  const text = sql ? value.replace(' ', 'T') + 'Z' : value;
  const time = Date.parse(text), date = new Date(text.slice(0, 10) + 'T00:00:00Z');
  return Number.isFinite(time) && Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === text.slice(0, 10) ? time : null;
}
// Locale/time zone options are fixed; share the expensive ICU formatter across rows.
const malaysiaFormatter = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kuching', dateStyle: 'medium', timeStyle: 'medium', hourCycle: 'h23' });
export function malaysiaTime(time) {
  return time === null ? null : malaysiaFormatter.format(time) + ' MYT (UTC+8)';
}
export function durationText(ms) {
  const days = Math.floor(ms / DAY), hours = Math.floor(ms % DAY / 3600000), minutes = Math.floor(ms % 3600000 / 60000), seconds = Math.floor(ms % 60000 / 1000), millis = ms % 1000;
  return `${days}d ${[hours, minutes, seconds].map(x => String(x).padStart(2, '0')).join(':')}${millis ? '.' + String(millis).padStart(3, '0') : ''}`;
}
export function ticketResolution(ticket, now = Date.now()) {
  const requested = timestamp(ticket.created_at), completion = timestamp(ticket.completed_at), event = timestamp(ticket.completion_event_at);
  const resolved = ['Done', 'Closed'].includes(ticket.status), allowed = RESOLUTION_LIMITS[ticket.priority] || null;
  const deadline = requested !== null && allowed ? requested + allowed * DAY : null;
  const base = { indicator: 'unavailable', label: 'Unavailable', resolved, allowed_days: allowed, requested_at: malaysiaTime(requested), resolved_at: null,
    updated_at_malaysia: malaysiaTime(timestamp(ticket.updated_at)), deadline_at: malaysiaTime(deadline), deadline_ms: deadline, elapsed_ms: null, elapsed_days: null, duration: null, overdue_ms: null };
  if (requested === null || !allowed || requested > now) return { ...base, limitation: 'Requested timestamp or priority is missing, invalid or in the future.' };
  // Exact evidence is required: older backfills used updated_at as an estimate.
  // Do not infer precision from an event which only shares the same calendar date.
  if (resolved && (completion === null || completion !== event || completion < requested || completion > now)) {
    return { ...base, limitation: 'Historical resolution date is not verified by a genuine completion/direct-closure event. Duration and performance rating are unavailable.' };
  }
  const end = resolved ? completion : now, elapsed = end - requested, overdue = Math.max(0, end - deadline);
  const indicator = end > deadline ? 'red' : !resolved && elapsed >= allowed * DAY * .8 ? 'yellow' : 'green';
  const label = indicator === 'red' ? resolved ? 'Resolved Late' : 'Overdue' : indicator === 'yellow' ? 'Near Due' : resolved ? 'Resolved on Time' : 'On Track';
  return { ...base, indicator, label, resolved_at: resolved ? malaysiaTime(completion) : null, elapsed_ms: elapsed, elapsed_days: elapsed / DAY,
    duration: durationText(elapsed), overdue_ms: overdue, limitation: null };
}
export function monitorTickets(rows, query, now = Date.now()) {
  const indicator = query.resolution || '', sort = query.sort || 'urgency';
  if (query.unresolved !== undefined && !['0', '1'].includes(query.unresolved)) throw Object.assign(new Error('Invalid unresolved filter.'), { status: 400 });
  if (typeof indicator !== 'string' || !['', 'red', 'yellow', 'green'].includes(indicator)) throw Object.assign(new Error('Invalid resolution indicator.'), { status: 400 });
  if (typeof sort !== 'string' || !RESOLUTION_SORTS.includes(sort)) throw Object.assign(new Error('Invalid ticket sort.'), { status: 400 });
  const list = rows.map(row => ({ ...row, resolution_monitor: ticketResolution(row, now) })).filter(row => (!indicator || row.resolution_monitor.indicator === indicator) && (query.unresolved !== '1' || !row.resolution_monitor.resolved));
  const id = (a, b) => Number(a.id) - Number(b.id);
  const priority = { High: 0, Medium: 1, Low: 2 };
  const attentionTie = (a, b) => (priority[a.priority] ?? 3) - (priority[b.priority] ?? 3)
    || timestamp(a.created_at) - timestamp(b.created_at) || id(a, b);
  const rank = r => r.resolved ? 4 : ({ red: 0, yellow: 1, green: 2, unavailable: 3 })[r.indicator];
  list.sort((a, b) => {
    if (sort === 'number_asc') return id(a, b);
    if (sort === 'number_desc') return id(b, a);
    if (sort.startsWith('requested_')) {
      const x = timestamp(a.created_at), y = timestamp(b.created_at);
      if (x === null || y === null) return x === y ? id(a, b) : x === null ? 1 : -1;
      return (sort === 'requested_asc' ? x - y : y - x) || id(a, b);
    }
    const x = a.resolution_monitor, y = b.resolution_monitor, group = rank(x) - rank(y);
    if (group) return group;
    if (!x.resolved && x.indicator === 'red') return y.overdue_ms - x.overdue_ms || attentionTie(a, b);
    if (!x.resolved && ['yellow', 'green'].includes(x.indicator)) return x.deadline_ms - y.deadline_ms || attentionTie(a, b);
    return id(a, b);
  });
  return list;
}
export const monitoringRequested = query => query.monitor === '1' || query.sort !== undefined || query.resolution !== undefined || query.unresolved !== undefined;
