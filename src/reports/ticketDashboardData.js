import { isSystemFocal, ticketScope } from '../ticketAccess.js';
import { monitorTickets } from '../ticketResolution.js';
import { STATUSES } from '../workflow.js';
import { ACTIVE_TICKETS } from '../ticketRetention.js';
import { pagination, resultPagination, queryText } from '../requestValidation.js';

// Shared unchanged dashboard definitions; PDF detail tables omit pagination only.
export async function ticketDashboardData(db, user, query = {}, { fullRegister = false, now = Date.now() } = {}) {
  const requested = pagination(query, 'register_page');
  const registerFilter = queryText(query.register_filter, 'register_filter', 20) || 'all';
  const registerQuery = queryText(query.register_q, 'register_q');
  if (!['all', 'open', 'completed'].includes(registerFilter)) throw Object.assign(new Error('Invalid register filter.'), { status: 400 });
  const own = user.role === 'user' && !isSystemFocal(user);
  const access = ticketScope(user, { report: true });
  const scope = `WHERE ${ACTIVE_TICKETS} AND ${access.clause}`;
  const p = access.params;
  const all = (sql) => db.prepare(sql).all(...p);
  const one = (sql) => db.prepare(sql).get(...p);

  const monthStart = db.kind === 'postgres'
    ? "to_char(date_trunc('month', timezone('UTC', CURRENT_TIMESTAMP)), 'YYYY-MM-DD HH24:MI:SS')"
    : "datetime('now', 'start of month')";
  const elapsedHours = db.kind === 'postgres'
    ? 'EXTRACT(EPOCH FROM (completed_at::timestamp - created_at::timestamp)) / 3600'
    : '(julianday(completed_at) - julianday(created_at)) * 24';
  const totals = await one(`
    SELECT COUNT(*) AS total,
           SUM(CASE WHEN status IN ('New', 'Acknowledged', 'In Progress') THEN 1 ELSE 0 END) AS open,
           SUM(CASE WHEN status = 'New' THEN 1 ELSE 0 END) AS awaiting,
           SUM(CASE WHEN status IN ('Done', 'Closed') THEN 1 ELSE 0 END) AS completed,
           SUM(CASE WHEN completed_at >= ${monthStart} THEN 1 ELSE 0 END) AS completed_this_month,
           AVG(CASE WHEN completed_at IS NOT NULL
                    THEN ${elapsedHours} END) AS avg_hours_to_complete
    FROM tickets t ${scope}
  `);

  // Reuse the monitor's exact SLA boundaries and permission/retention scope.
  const outstanding = monitorTickets(await all(`SELECT t.id, t.status, t.priority, t.created_at
    FROM tickets t ${scope} AND t.status NOT IN ('Done', 'Closed')`), { unresolved: '1' }, now);
  totals.overdue = outstanding.filter(ticket => ticket.resolution_monitor.indicator === 'red').length;
  totals.near_due = outstanding.filter(ticket => ticket.resolution_monitor.indicator === 'yellow').length;

  const statusRows = await all(`SELECT status, COUNT(*) AS n FROM tickets t ${scope} GROUP BY status`);
  const byStatus = STATUSES.map((s) => ({
    status: s,
    count: statusRows.find((r) => r.status === s)?.n || 0,
  }));

  const byPriority = await all(`SELECT priority, COUNT(*) AS count
    FROM tickets t ${scope} GROUP BY priority`);

  const byCategory = await all(`
    SELECT category,
           COUNT(*) AS total,
           SUM(CASE WHEN status IN ('Done', 'Closed') THEN 1 ELSE 0 END) AS completed
    FROM tickets t ${scope}
    GROUP BY category ORDER BY total DESC
  `);

  // Completions per ISO-ish week (weeks start Monday) for the last 12 weeks, zero-filled.
  const weekStart = db.kind === 'postgres'
    ? "to_char(date_trunc('week', completed_at::timestamp), 'YYYY-MM-DD')"
    : "date(completed_at, 'weekday 0', '-6 days')";
  const cutoff = db.kind === 'postgres'
    ? "to_char(timezone('UTC', CURRENT_TIMESTAMP) - INTERVAL '84 days', 'YYYY-MM-DD')"
    : "date('now', '-84 days')";
  const weekRows = await all(`
    SELECT ${weekStart} AS week_start, COUNT(*) AS n
    FROM tickets t ${scope} AND completed_at >= ${cutoff}
    GROUP BY week_start
  `);
  const weekly = [];
  const thisMonday = new Date();
  thisMonday.setUTCHours(0, 0, 0, 0);
  thisMonday.setUTCDate(thisMonday.getUTCDate() - ((thisMonday.getUTCDay() + 6) % 7));
  for (let i = 11; i >= 0; i--) {
    const d = new Date(thisMonday);
    d.setUTCDate(d.getUTCDate() - i * 7);
    const key = d.toISOString().slice(0, 10);
    weekly.push({ week_start: key, completed: weekRows.find((r) => r.week_start === key)?.n || 0 });
  }

  // Workload per staff member (who has what open, who finished what).
  const byAssignee = (own || isSystemFocal(user))
    ? []
    : await db
        .prepare(`
          SELECT u.id, u.name,
                 (SELECT COUNT(*) FROM tickets t
                   WHERE ${ACTIVE_TICKETS} AND t.assigned_to = u.id AND t.status IN ('Acknowledged', 'In Progress')) AS open,
                 (SELECT COUNT(*) FROM tickets t WHERE ${ACTIVE_TICKETS} AND t.completed_by = u.id) AS completed
          FROM users u
          -- Admins handle jobs; anyone else appears only if they have handled one.
          WHERE u.role = 'admin'
             OR EXISTS (SELECT 1 FROM tickets t WHERE t.assigned_to = u.id OR t.completed_by = u.id)
          ORDER BY completed DESC, open DESC, u.name
        `)
        .all();

  // The request register: every inquiry ever submitted, open and completed,
  // Highest ticket number first, regardless of later activity on older tickets.
  let registerScope = scope;
  const registerParams = [...p];
  if (registerFilter === 'open') registerScope += " AND t.status IN ('New', 'Acknowledged', 'In Progress')";
  if (registerFilter === 'completed') registerScope += " AND t.status IN ('Done', 'Closed')";
  if (registerQuery) {
    registerScope += ` AND (t.title LIKE ? OR COALESCE(t.department, '') LIKE ? OR t.category LIKE ?
      OR t.status LIKE ? OR COALESCE(t.resolution_note, '') LIKE ? OR c.name LIKE ?
      OR COALESCE(a.name, '') LIKE ? OR COALESCE(d.name, '') LIKE ? OR COALESCE(t.location, '') LIKE ?)`;
    registerParams.push(...Array(9).fill(`%${registerQuery}%`));
  }
  const registerJoins = `FROM tickets t JOIN users c ON c.id = t.created_by
    LEFT JOIN users a ON a.id = t.assigned_to LEFT JOIN users d ON d.id = t.completed_by`;
  const { total: registerTotal } = await db.prepare(`SELECT count(*) AS total ${registerJoins} ${registerScope}`).get(...registerParams);
  const { page, limit, offset, pages } = resultPagination(requested, registerTotal);
  const register = await db.prepare(`
    SELECT t.id, t.title, t.department, t.location, t.category, t.priority, t.status,
           t.created_at, t.updated_at, t.completed_at, t.resolution_note,
           c.name AS created_by_name, a.name AS assigned_to_name, d.name AS completed_by_name
    FROM tickets t
    JOIN users c ON c.id = t.created_by
    LEFT JOIN users a ON a.id = t.assigned_to
    LEFT JOIN users d ON d.id = t.completed_by
    ${registerScope}
    ORDER BY t.id DESC
    ${fullRegister ? '' : 'LIMIT ? OFFSET ?'}
  `).all(...registerParams, ...(fullRegister ? [] : [limit, offset]));

  return { scope: isSystemFocal(user) ? 'system' : own ? 'mine' : 'all', totals, byStatus, byCategory, byPriority, weekly, byAssignee, register,
    pagination: { page, limit, total: registerTotal, pages } };
}
