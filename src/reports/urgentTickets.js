import { isSystemFocal, ticketScope } from '../ticketAccess.js';
import { ACTIVE_TICKETS } from '../ticketRetention.js';
import { monitorTickets, durationText } from '../ticketResolution.js';

// Same visibility scope as the Ticketing dashboard and All Tickets monitor.
// Workload data and the existing dashboard/PDF datasets are left intact.
export async function urgentTickets(db, user, now = Date.now(), { mixed = false } = {}) {
  const access = ticketScope(user, { report: true });
  const records = await db.prepare(`SELECT t.id, t.title, t.category, t.priority, t.status, t.created_at, t.updated_at
    FROM tickets t WHERE ${ACTIVE_TICKETS} AND ${access.clause} ORDER BY t.id`).all(...access.params);
  const monitored = monitorTickets(records, { sort: 'urgency', unresolved: '1' }, now);
  const urgent = monitored.filter(ticket => ticket.resolution_monitor.indicator === 'red');
  const nearDue = monitored.filter(ticket => ticket.resolution_monitor.indicator === 'yellow');
  const upcoming = monitored.filter(ticket => ticket.resolution_monitor.indicator === 'green');
  const mode = urgent.length ? 'red' : nearDue.length ? 'yellow' : upcoming.length ? 'green' : 'empty';
  const attention = mixed ? (urgent.length || nearDue.length ? [...urgent, ...nearDue] : upcoming)
    : mode === 'red' ? urgent : mode === 'yellow' ? nearDue : mode === 'green' ? upcoming : [];
  return { total: urgent.length, mode, attention_total: attention.length, as_of: new Date(now).toISOString(), time_zone: 'Asia/Kuching', system_categories_available: false,
    unassessed_count: monitored.filter(ticket => ticket.resolution_monitor.indicator === 'unavailable').length,
    tickets: attention.slice(0, 5).map(ticket => ({ id: ticket.id, title: ticket.title, category: ticket.category,
      deadline_at: ticket.resolution_monitor.deadline_at, system_category: null, priority: ticket.priority, indicator: ticket.resolution_monitor.indicator,
      resolution_label: ticket.resolution_monitor.label,
      remaining_ms: Math.max(0, ticket.resolution_monitor.deadline_ms - now),
      time_remaining: durationText(Math.max(0, ticket.resolution_monitor.deadline_ms - now)),
      overdue_ms: ticket.resolution_monitor.overdue_ms, overdue_duration: durationText(ticket.resolution_monitor.overdue_ms) })) };
}
