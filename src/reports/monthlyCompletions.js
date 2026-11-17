import { isSystemFocal, ticketScope } from '../ticketAccess.js';
import { ACTIVE_TICKETS } from '../ticketRetention.js';

export function malaysiaMonth(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kuching', year: 'numeric', month: '2-digit' }).formatToParts(now);
  return Object.fromEntries(parts.filter(p => ['month', 'year'].includes(p.type)).map(p => [p.type, Number(p.value)]));
}

export async function monthlyCompletions(db, user, query = {}, now = new Date()) {
  const defaults = malaysiaMonth(now);
  const parse = (name, min, max) => {
    const value = query[name];
    if (value === undefined) return defaults[name];
    if (typeof value !== 'string' || !/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
      throw Object.assign(new Error(`Invalid ${name}.`), { status: 400 });
    }
    return Number(value);
  };
  if (Object.keys(query).some(key => !['month', 'year'].includes(key))) throw Object.assign(new Error('Only month and year are supported.'), { status: 400 });
  const month = parse('month', 1, 12), year = parse('year', 1000, 9999);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const weeks = [1, 8, 15, 22].map((start, index) => ({ label: `Week ${index + 1}`, start_day: start,
    end_day: index === 3 ? lastDay : start + 6, completed: 0 }));
  const access = ticketScope(user, { report: true });
  // Older migrations populated completed_at from updated_at. Require a genuine
  // completion/direct-closure event; ordinary Done -> Closed preserves its date.
  // The scalar audit lookup counts each ticket once despite multiple workflow events.
  const rows = await db.prepare(`SELECT t.completed_at, (
    SELECT MAX(e.created_at) FROM ticket_events e WHERE e.ticket_id = t.id AND
    ((e.action = 'complete' AND e.to_status = 'Done') OR
     (e.action = 'close' AND e.to_status = 'Closed' AND e.from_status NOT IN ('Done', 'Closed')))
    ) AS completion_event_at
    FROM tickets t WHERE ${ACTIVE_TICKETS} AND t.status IN ('Done', 'Closed') AND ${access.clause}`)
    .all(...access.params);
  const parseTimestamp = raw => {
    // Stored completion fields are UTC SQL timestamps; explicit ISO offsets are accepted.
    const clock = '(?:[01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d';
    const sql = typeof raw === 'string' && new RegExp(`^\\d{4}-\\d{2}-\\d{2} ${clock}(?:\\.\\d+)?$`).test(raw);
    const iso = typeof raw === 'string' && new RegExp(`^\\d{4}-\\d{2}-\\d{2}T${clock}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:\\d{2})$`).test(raw);
    const stamp = sql ? raw.replace(' ', 'T') + 'Z' : iso ? raw : '';
    const utc = new Date(stamp), calendar = new Date(stamp.slice(0, 10) + 'T00:00:00Z');
    if (!Number.isFinite(utc.getTime()) || !Number.isFinite(calendar.getTime())
        || calendar.toISOString().slice(0, 10) !== stamp.slice(0, 10)) return null;
    return new Date(utc.getTime() + 8 * 60 * 60 * 1000);
  };
  let excluded = 0;
  const availableYears = new Set([defaults.year]);
  for (const row of rows) {
    const local = parseTimestamp(row.completed_at), event = parseTimestamp(row.completion_event_at);
    // The latest genuine completion must corroborate the recorded Malaysia date.
    // A legacy last-update estimate must not move a ticket into another month/week.
    if (!local || !event || local.toISOString().slice(0, 10) !== event.toISOString().slice(0, 10)) {
      excluded++; continue;
    }
    availableYears.add(local.getUTCFullYear());
    if (local.getUTCFullYear() !== year || local.getUTCMonth() + 1 !== month) continue;
    weeks[Math.min(3, Math.floor((local.getUTCDate() - 1) / 7))].completed++;
  }
  const totalCompleted = weeks.reduce((sum, week) => sum + week.completed, 0);
  // Strictly greater retains the earliest week when multiple weeks tie.
  const highest = weeks.reduce((best, week) => week.completed > (best?.completed || 0) ? week : best, null);
  return { available_years: [...availableYears].sort((a, b) => b - a), total_completed: totalCompleted,
    highest_completion: highest, highest_tie_rule: 'Earliest week wins ties', month, year, timeZone: 'Asia/Kuching', weeks, excluded_unverified: excluded };
}
