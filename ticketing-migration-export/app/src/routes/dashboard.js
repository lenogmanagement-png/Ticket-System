import { Router } from 'express';
import db from '../db.js';
import { requireAuth } from '../middleware.js';
import { STATUSES, CATEGORIES, PRIORITIES, DEPARTMENTS } from '../workflow.js';

const router = Router();
router.use(requireAuth);

// Form options, so the frontend doesn't hard-code them.
router.get('/options', (req, res) => {
  res.json({ statuses: STATUSES, categories: CATEGORIES, priorities: PRIORITIES, departments: DEPARTMENTS });
});

// Aggregated numbers for the dashboard. Plain users get stats for their own
// tickets only; personnel/admin see everything.
router.get('/', (req, res) => {
  const own = req.user.role === 'user';
  const scope = own ? 'WHERE t.created_by = ?' : 'WHERE 1 = 1';
  const p = own ? [req.user.id] : [];
  const all = (sql) => db.prepare(sql).all(...p);
  const one = (sql) => db.prepare(sql).get(...p);

  const totals = one(`
    SELECT COUNT(*) AS total,
           SUM(status IN ('New', 'Acknowledged', 'In Progress')) AS open,
           SUM(status = 'New') AS awaiting,
           SUM(completed_at IS NOT NULL) AS completed,
           SUM(completed_at >= datetime('now', 'start of month')) AS completed_this_month,
           AVG(CASE WHEN completed_at IS NOT NULL
                    THEN (julianday(completed_at) - julianday(created_at)) * 24 END) AS avg_hours_to_complete
    FROM tickets t ${scope}
  `);

  const statusRows = all(`SELECT status, COUNT(*) AS n FROM tickets t ${scope} GROUP BY status`);
  const byStatus = STATUSES.map((s) => ({
    status: s,
    count: statusRows.find((r) => r.status === s)?.n || 0,
  }));

  const byCategory = all(`
    SELECT category,
           COUNT(*) AS total,
           SUM(completed_at IS NOT NULL) AS completed
    FROM tickets t ${scope}
    GROUP BY category ORDER BY total DESC
  `);

  // Completions per ISO-ish week (weeks start Monday) for the last 12 weeks, zero-filled.
  const weekRows = all(`
    SELECT date(completed_at, 'weekday 0', '-6 days') AS week_start, COUNT(*) AS n
    FROM tickets t ${scope} AND completed_at >= date('now', '-84 days')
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
  const byAssignee = own
    ? []
    : db
        .prepare(`
          SELECT u.id, u.name,
                 (SELECT COUNT(*) FROM tickets t
                   WHERE t.assigned_to = u.id AND t.status IN ('Acknowledged', 'In Progress')) AS open,
                 (SELECT COUNT(*) FROM tickets t WHERE t.completed_by = u.id) AS completed
          FROM users u
          -- Admins handle jobs; anyone else appears only if they have handled one.
          WHERE u.role = 'admin'
             OR EXISTS (SELECT 1 FROM tickets t WHERE t.assigned_to = u.id OR t.completed_by = u.id)
          ORDER BY completed DESC, open DESC, u.name
        `)
        .all();

  // The request register: every inquiry ever submitted, open and completed,
  // most recently active first.
  const register = all(`
    SELECT t.id, t.title, t.department, t.location, t.category, t.priority, t.status,
           t.created_at, t.updated_at, t.completed_at, t.resolution_note,
           c.name AS created_by_name, a.name AS assigned_to_name, d.name AS completed_by_name
    FROM tickets t
    JOIN users c ON c.id = t.created_by
    LEFT JOIN users a ON a.id = t.assigned_to
    LEFT JOIN users d ON d.id = t.completed_by
    ${scope}
    ORDER BY t.updated_at DESC, t.id DESC
  `);

  res.json({ scope: own ? 'mine' : 'all', totals, byStatus, byCategory, weekly, byAssignee, register });
});

export default router;
