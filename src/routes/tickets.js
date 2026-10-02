import { Router } from 'express';
import db from '../db.js';
import { requireAuth } from '../middleware.js';
import { canTransition, availableActions, STATUSES } from '../workflow.js';

const router = Router();
router.use(requireAuth);

// Join tickets with creator/assignee names and attach the current user's allowed actions.
const SELECT_TICKET = `
  SELECT t.*,
         c.name AS created_by_name,
         a.name AS assigned_to_name
  FROM tickets t
  JOIN users c ON c.id = t.created_by
  LEFT JOIN users a ON a.id = t.assigned_to
`;

function decorate(ticket, user) {
  return { ...ticket, actions: availableActions(ticket, user) };
}

// List tickets. Plain users see only their own; personnel/admin see all.
// Optional ?status=... filter.
router.get('/', (req, res) => {
  const { status } = req.query;
  const clauses = [];
  const params = [];

  if (req.user.role === 'user') {
    clauses.push('t.created_by = ?');
    params.push(req.user.id);
  }
  if (status && STATUSES.includes(status)) {
    clauses.push('t.status = ?');
    params.push(status);
  }

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare(`${SELECT_TICKET} ${where} ORDER BY t.updated_at DESC`)
    .all(...params);

  res.json({ tickets: rows.map((t) => decorate(t, req.user)) });
});

router.get('/:id', (req, res) => {
  const ticket = db.prepare(`${SELECT_TICKET} WHERE t.id = ?`).get(req.params.id);
  if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });

  if (req.user.role === 'user' && ticket.created_by !== req.user.id) {
    return res.status(403).json({ error: 'You can only view your own tickets.' });
  }
  res.json({ ticket: decorate(ticket, req.user) });
});

// Create a ticket. Any authenticated user may submit an inquiry/request.
router.post('/', (req, res) => {
  const title = (req.body.title || '').trim();
  const description = (req.body.description || '').trim();

  if (!title || !description) {
    return res.status(400).json({ error: 'Title and description are required.' });
  }

  const info = db
    .prepare('INSERT INTO tickets (title, description, created_by) VALUES (?, ?, ?)')
    .run(title, description, req.user.id);

  const ticket = db.prepare(`${SELECT_TICKET} WHERE t.id = ?`).get(info.lastInsertRowid);
  res.status(201).json({ ticket: decorate(ticket, req.user) });
});

// Apply a lifecycle action: acknowledge | start | complete | close | reopen.
router.post('/:id/:action', (req, res) => {
  const { id, action } = req.params;
  const ticket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(id);
  if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });

  const verdict = canTransition(action, ticket, req.user);
  if (!verdict.ok) return res.status(verdict.status).json({ error: verdict.message });

  // When personnel acknowledges an unassigned ticket, assign it to them.
  const shouldAssign =
    action === 'acknowledge' && !ticket.assigned_to && req.user.role !== 'user';

  db.prepare(
    `UPDATE tickets
       SET status = ?,
           assigned_to = COALESCE(?, assigned_to),
           updated_at = datetime('now')
     WHERE id = ?`
  ).run(verdict.to, shouldAssign ? req.user.id : null, id);

  const updated = db.prepare(`${SELECT_TICKET} WHERE t.id = ?`).get(id);
  res.json({ ticket: decorate(updated, req.user) });
});

export default router;
