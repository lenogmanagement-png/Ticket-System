import { ACTIVE_TICKETS } from '../ticketRetention.js';
import { ticketDashboardData } from './ticketDashboardData.js';
import { stableSummary, distribution, reportError } from './snapshot.js';
import { summaryPdf } from './summaryPdf.js';

const duration = hours => hours === null || hours === undefined ? '—'
  : hours < 1 ? `${Math.max(1, Math.round(hours * 60))} min`
  : hours < 48 ? `${hours.toFixed(1)} h` : `${(hours / 24).toFixed(1)} days`;

export async function ticketSummaryPdf(db, user, query) {
  if (Object.keys(query).some(key => !['register_filter', 'register_q'].includes(key))) {
    throw reportError(400, 'Only the existing request register filters are supported.');
  }
  const own = user.role === 'user';
  const read = () => db.prepare(`SELECT t.id, t.title, t.department, t.location, t.category, t.priority, t.status,
    t.created_at, t.updated_at, t.completed_at, t.resolution_note,
    c.name AS created_by_name, a.name AS assigned_to_name, d.name AS completed_by_name
    FROM tickets t JOIN users c ON c.id = t.created_by
    LEFT JOIN users a ON a.id = t.assigned_to LEFT JOIN users d ON d.id = t.completed_by
    WHERE ${ACTIVE_TICKETS}${own ? ' AND t.created_by = ?' : ''} ORDER BY t.id`).all(...(own ? [user.id] : []));
  return stableSummary({ db, user, read,
    summarize: async records => {
      const data = await ticketDashboardData(db, user, query, { fullRegister: true });
      const count = status => Number(data.byStatus.find(row => row.status === status)?.count || 0);
      const totals = data.totals;
      return {
        title: 'Ticketing Dashboard Summary', generatedAt: new Date(),
        period: 'All time through generation; no dashboard date filter exists.',
        scope: own ? 'Only tickets submitted by your account; removed records excluded.' : 'All tickets available to your Management account; removed records excluded.',
        notes: [
          `Register filters: ${query.register_filter || 'all'}; search: ${query.register_q || 'none'}. Filters apply ONLY to the register table, matching the dashboard. Summary statistics and charts cover the full authorized scope.`,
          'Monthly totals and the existing 12-week completion series use UTC. Stored timestamps below are UTC; the Asia/Kuching generation time is a reference conversion only.',
          'Outstanding tickets follow the Open definition: New, Acknowledged or In Progress. Overdue tickets cannot be assessed: no ticket due-date or SLA rule is defined.',
        ],
        kpis: [
          ['Total tickets', totals.total || 0], ['Open / outstanding', totals.open || 0],
          ['Awaiting acknowledgement', totals.awaiting || 0], ['Jobs completed (Done + Closed)', totals.completed || 0],
          ['Completed this month (UTC)', totals.completed_this_month || 0], ['Average time to complete', duration(totals.avg_hours_to_complete)],
          ['In Progress', count('In Progress')], ['Closed', count('Closed')],
        ],
        charts: [
          { title: 'Tickets by status', rows: data.byStatus.map(row => [row.status, Number(row.count)]) },
          { title: 'Tickets by department', rows: distribution(records, 'department') },
          { title: 'Tickets by category', rows: data.byCategory.map(row => [row.category, Number(row.total)]) },
          { title: 'Priority distribution', rows: distribution(records, 'priority') },
          { title: 'Jobs completed per week — existing 12-week series (UTC)', rows: data.weekly.map(row => [`Week of ${row.week_start}`, Number(row.completed)]) },
        ],
        tables: [
          ...(own ? [] : [{ title: 'Staff workload — existing dashboard scope',
            columns: [{ label: 'Staff member', width: 3 }, { label: 'Open assigned jobs', width: 1 }, { label: 'Completed jobs', width: 1 }],
            rows: data.byAssignee.map(row => [row.name, row.open, row.completed]) }]),
          { title: 'Ticket register — all matching pages',
            note: `${data.pagination.total} matching records. This table follows the register filters; no descriptions, comments or attachments are included. Submitted timestamps are UTC.`,
            columns: [{ label: 'Ticket', width: .6 }, { label: 'Title', width: 2.6 }, { label: 'Department', width: 1.2 },
              { label: 'Category', width: 1.6 }, { label: 'Priority', width: .7 }, { label: 'Status', width: 1 }, { label: 'Submitted (UTC)', width: 1.4 }],
            rows: data.register.map(row => [`#${row.id}`, row.title, row.department, row.category, row.priority, row.status, row.created_at]) },
        ],
      };
    }, render: summaryPdf });
}
