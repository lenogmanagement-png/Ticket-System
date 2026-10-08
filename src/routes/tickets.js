import { Router } from 'express';
import db from '../db.js';
import { requireAuth } from '../middleware.js';
import { parseTicketUpload } from '../ticketUpload.js';
import { canTransition, availableActions, STATUSES, CATEGORIES, PRIORITIES, DEPARTMENTS } from '../workflow.js';

const router = Router();
router.use(requireAuth);

// Join tickets with creator/assignee/completer names and attach the current user's allowed actions.
const SELECT_TICKET = `
  SELECT t.*,
         c.name AS created_by_name,
         a.name AS assigned_to_name,
         d.name AS completed_by_name
  FROM tickets t
  JOIN users c ON c.id = t.created_by
  LEFT JOIN users a ON a.id = t.assigned_to
  LEFT JOIN users d ON d.id = t.completed_by
`;

function decorate(ticket, user) {
  const attachment = db.prepare('SELECT name, mime_type, size FROM ticket_attachments WHERE ticket_id = ?').get(ticket.id);
  return {
    ...ticket,
    actions: availableActions(ticket, user),
    attachment: attachment ? { ...attachment, url: `/api/tickets/${ticket.id}/attachment` } : null,
    comment_count: db.prepare('SELECT COUNT(*) AS n FROM ticket_comments WHERE ticket_id = ?').get(ticket.id).n,
  };
}

const logEvent = db.prepare(
  `INSERT INTO ticket_events (ticket_id, action, from_status, to_status, actor_id, note)
   VALUES (?, ?, ?, ?, ?, ?)`
);

// Build the WHERE clause shared by the list and export endpoints.
// Plain users see only their own; personnel/admin see all.
// Filters: status, category, q (text search), from/to (YYYY-MM-DD, on created_at).
function buildFilters(req) {
  const { status, category, q, from, to } = req.query;
  const clauses = [];
  const params = [];

  // ?mine=1 limits staff to their own tickets (the "My requests" tab).
  if (req.user.role === 'user' || req.query.mine === '1') {
    clauses.push('t.created_by = ?');
    params.push(req.user.id);
  }
  if (status && STATUSES.includes(status)) {
    clauses.push('t.status = ?');
    params.push(status);
  }
  // Any value is accepted here so older tickets with retired categories stay filterable.
  if (category) {
    clauses.push('t.category = ?');
    params.push(category);
  }
  if (q && q.trim()) {
    clauses.push(
      "(t.title LIKE ? OR t.description LIKE ? OR t.category LIKE ? OR IFNULL(t.department, '') LIKE ? OR IFNULL(t.location, '') LIKE ?)"
    );
    const like = `%${q.trim()}%`;
    params.push(like, like, like, like, like);
  }
  if (from && /^\d{4}-\d{2}-\d{2}$/.test(from)) {
    clauses.push('date(t.created_at) >= ?');
    params.push(from);
  }
  if (to && /^\d{4}-\d{2}-\d{2}$/.test(to)) {
    clauses.push('date(t.created_at) <= ?');
    params.push(to);
  }

  return { where: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

router.get('/', (req, res) => {
  const { where, params } = buildFilters(req);
  const rows = db
    .prepare(`${SELECT_TICKET} ${where} ORDER BY t.updated_at DESC`)
    .all(...params);

  res.json({ tickets: rows.map((t) => decorate(t, req.user)) });
});

// Download the (filtered) ticket list as a spreadsheet-friendly CSV.
router.get('/export.csv', (req, res) => {
  const { where, params } = buildFilters(req);
  const rows = db.prepare(`${SELECT_TICKET} ${where} ORDER BY t.id`).all(...params);

  const columns = [
    ['ID', 'id'],
    ['Title', 'title'],
    ['Description', 'description'],
    ['Department', 'department'],
    ['Location', 'location'],
    ['Category', 'category'],
    ['Priority', 'priority'],
    ['Status', 'status'],
    ['Submitted by', 'created_by_name'],
    ['Assigned to', 'assigned_to_name'],
    ['Submitted at (UTC)', 'created_at'],
    ['Completed at (UTC)', 'completed_at'],
    ['Completed by', 'completed_by_name'],
    ['Resolution note', 'resolution_note'],
    ['Last updated (UTC)', 'updated_at'],
  ];
  const cell = (v) => {
    if (v === null || v === undefined) return '';
    let s = String(v);
    // Neutralise spreadsheet formula injection.
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [
    columns.map(([h]) => cell(h)).join(','),
    ...rows.map((r) => columns.map(([, k]) => cell(r[k])).join(',')),
  ];

  const stamp = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="tickets-${stamp}.csv"`);
  res.send('﻿' + lines.join('\r\n')); // BOM so Excel reads UTF-8 correctly
});

function loadVisibleTicket(req, res) {
  const ticket = db.prepare(`${SELECT_TICKET} WHERE t.id = ?`).get(req.params.id);
  if (!ticket) {
    res.status(404).json({ error: 'Ticket not found.' });
    return null;
  }
  if (req.user.role === 'user' && ticket.created_by !== req.user.id) {
    res.status(403).json({ error: 'You can only view your own tickets.' });
    return null;
  }
  return ticket;
}

router.get('/:id', (req, res) => {
  const ticket = loadVisibleTicket(req, res);
  if (ticket) res.json({ ticket: decorate(ticket, req.user) });
});

// Attachments follow the ticket's access rules; they are never public files.
router.get('/:id/attachment', (req, res) => {
  const ticket = loadVisibleTicket(req, res);
  if (!ticket) return;
  const attachment = db.prepare('SELECT mime_type, data FROM ticket_attachments WHERE ticket_id = ?').get(ticket.id);
  if (!attachment) return res.status(404).json({ error: 'Attachment not found.' });
  res.set({
    'Content-Type': attachment.mime_type,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
  });
  res.send(attachment.data);
});

// Full activity history for one ticket, oldest first.
router.get('/:id/history', (req, res) => {
  const ticket = loadVisibleTicket(req, res);
  if (!ticket) return;
  const events = db
    .prepare(
      `SELECT e.id, e.action, e.from_status, e.to_status, e.note, e.created_at,
              u.name AS actor_name
       FROM ticket_events e
       LEFT JOIN users u ON u.id = e.actor_id
       WHERE e.ticket_id = ?
       ORDER BY e.created_at, e.id`
    )
    .all(ticket.id);
  res.json({ events });
});

// Management ('personnel') accounts may submit tickets but not change them.
const SELECT_COMMENT = `SELECT c.id, c.ticket_id, c.author_id, c.body, c.created_at,
  u.name AS author_name, u.role AS author_role FROM ticket_comments c
  JOIN users u ON u.id = c.author_id`;

router.get('/:id/comments', (req, res) => {
  const ticket = loadVisibleTicket(req, res);
  if (!ticket) return;
  res.set('Cache-Control', 'private, no-store');
  res.json({ comments: db.prepare(`${SELECT_COMMENT} WHERE c.ticket_id = ? ORDER BY c.id`).all(ticket.id) });
});

router.post('/:id/comments', (req, res) => {
  const ticket = loadVisibleTicket(req, res);
  if (!ticket) return;
  const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
  if (!body || body.length > 5000) return res.status(400).json({ error: 'Comments must contain 1 to 5000 characters.' });
  const id = db.transaction(() => {
    const { lastInsertRowid } = db.prepare('INSERT INTO ticket_comments (ticket_id, author_id, body) VALUES (?, ?, ?)')
      .run(ticket.id, req.user.id, body);
    logEvent.run(ticket.id, 'comment', ticket.status, ticket.status, req.user.id, body);
    db.prepare("UPDATE tickets SET updated_at = datetime('now') WHERE id = ?").run(ticket.id);
    return lastInsertRowid;
  })();
  res.status(201).json({ comment: db.prepare(`${SELECT_COMMENT} WHERE c.id = ?`).get(id) });
});

const VIEW_ONLY = 'Management accounts have view-only access and cannot change tickets.';

// Create a ticket. Any authenticated user may submit an inquiry/request.
router.post('/', parseTicketUpload, (req, res) => {
  const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
  const description = typeof req.body?.description === 'string' ? req.body.description.trim() : '';
  const requestedDepartment = req.body?.department || req.user.department || '';
  const department = typeof requestedDepartment === 'string'
    ? DEPARTMENTS.find((value) => value.toLowerCase() === requestedDepartment.trim().toLowerCase()) || requestedDepartment
    : requestedDepartment;
  const category = req.body?.category || '';
  const priority = req.body?.priority || 'Medium';

  if (!title || !description) {
    return res.status(400).json({ error: 'Title and description are required.' });
  }
  if (!DEPARTMENTS.includes(department)) {
    return res.status(400).json({ error: `Please choose a department: ${DEPARTMENTS.join(', ')}.` });
  }
  if (!CATEGORIES.includes(category)) {
    return res.status(400).json({ error: `Please choose a category: ${CATEGORIES.join(', ')}.` });
  }
  if (!PRIORITIES.includes(priority)) {
    return res.status(400).json({ error: `Priority must be one of: ${PRIORITIES.join(', ')}.` });
  }

  const id = db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO tickets (title, description, department, category, priority, created_by)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(title, description, department, category, priority, req.user.id);
    logEvent.run(info.lastInsertRowid, 'submit', null, 'New', req.user.id, null);
    if (req.file) {
      db.prepare('INSERT INTO ticket_attachments (ticket_id, name, mime_type, size, data) VALUES (?, ?, ?, ?, ?)')
        .run(info.lastInsertRowid, req.file.originalname, req.file.mimetype, req.file.size, req.file.buffer);
    }
    return info.lastInsertRowid;
  })();

  const ticket = db.prepare(`${SELECT_TICKET} WHERE t.id = ?`).get(id);
  res.status(201).json({ ticket: decorate(ticket, req.user) });
});

// Admins can permanently delete an unwanted ticket. Its activity log and image
// attachment go with it (ON DELETE CASCADE).
router.delete('/:id', (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Only admins can delete tickets.' });
  const { changes } = db.prepare('DELETE FROM tickets WHERE id = ?').run(req.params.id);
  if (!changes) return res.status(404).json({ error: 'Ticket not found.' });
  res.json({ ok: true });
});

// Apply a lifecycle action: acknowledge | start | complete | close | reopen.
// Optional body: { note } — stored in the activity log; for "complete" it is
// also saved as the ticket's resolution note.
router.post('/:id/:action', (req, res) => {
  if (req.user.role === 'personnel') return res.status(403).json({ error: VIEW_ONLY });
  const { id, action } = req.params;
  const ticket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(id);
  if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });

  const verdict = canTransition(action, ticket, req.user);
  if (!verdict.ok) return res.status(verdict.status).json({ error: verdict.message });

  const note = ((req.body && req.body.note) || '').trim() || null;

  // When personnel acknowledges an unassigned ticket, assign it to them.
  const shouldAssign =
    action === 'acknowledge' && !ticket.assigned_to && req.user.role !== 'user';

  db.transaction(() => {
    db.prepare(
      `UPDATE tickets
         SET status = ?,
             assigned_to = COALESCE(?, assigned_to),
             updated_at = datetime('now')
       WHERE id = ?`
    ).run(verdict.to, shouldAssign ? req.user.id : null, id);

    if (action === 'complete') {
      db.prepare(
        `UPDATE tickets
           SET completed_at = datetime('now'), completed_by = ?, resolution_note = ?
         WHERE id = ?`
      ).run(req.user.id, note, id);
    } else if (action === 'close' && !ticket.completed_at) {
      // Admin closed it without it ever being marked done — still record when it ended.
      db.prepare(
        `UPDATE tickets SET completed_at = datetime('now'), completed_by = ?,
                resolution_note = COALESCE(?, resolution_note)
         WHERE id = ?`
      ).run(req.user.id, note, id);
    } else if (action === 'reopen') {
      // Work is no longer finished; the old completion stays in the activity log.
      db.prepare(
        'UPDATE tickets SET completed_at = NULL, completed_by = NULL, resolution_note = NULL WHERE id = ?'
      ).run(id);
    }

    logEvent.run(id, action, ticket.status, verdict.to, req.user.id, note);
  })();

  const updated = db.prepare(`${SELECT_TICKET} WHERE t.id = ?`).get(id);
  res.json({ ticket: decorate(updated, req.user) });
});

export default router;
