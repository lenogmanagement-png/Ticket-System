import { ACTIVE_TICKETS } from '../ticketRetention.js';
import { monitorTickets, durationText } from '../ticketResolution.js';

// Same visibility scope as the Ticketing dashboard and All Tickets monitor.
// Workload data and the existing dashboard/PDF datasets are left intact.
export async function urgentTickets(db, user, now = Date.now()) {
  const own = user.role === 'user';
  const records = await db.prepare(`SELECT t.id, t.title, t.category, t.priority, t.status, t.created_at, t.updated_at
    FROM tickets t WHERE ${ACTIVE_TICKETS}${own ? ' AND t.created_by = ?' : ''} ORDER BY t.id`).all(...(own ? [user.id] : []));
  const monitored = monitorTickets(records, { sort: 'urgency', unresolved: '1' }, now);
  const urgent = monitored.filter(ticket => ticket.resolution_monitor.indicator === 'red');
  return { total: urgent.length, as_of: new Date(now).toISOString(), time_zone: 'Asia/Kuching', system_categories_available: false,
    unassessed_count: monitored.filter(ticket => ticket.resolution_monitor.indicator === 'unavailable').length,
    tickets: urgent.slice(0, 5).map(ticket => ({ id: ticket.id, title: ticket.title, category: ticket.category,
      system_category: null, priority: ticket.priority, indicator: ticket.resolution_monitor.indicator,
      overdue_ms: ticket.resolution_monitor.overdue_ms, overdue_duration: durationText(ticket.resolution_monitor.overdue_ms) })) };
}
