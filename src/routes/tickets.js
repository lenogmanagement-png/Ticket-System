import { attachTicketAccess, isSystemFocal, isTicketSuperAdmin, ticketScope, ticketUser } from '../ticketAccess.js';
import { submissionRoutingAvailable } from '../routingAvailability.js';
import { asyncHandler } from '../asyncRouter.js';
import { requireRouting, activeCategoryRoute, canViewTicket, notifyTicket, recordAssignment, eligibleFocal, assertAdmin, error, queueLabel } from '../systemCategories.js';
import { Router } from '../asyncRouter.js';
import db from '../runtimeDb.js';
import { requireAuth } from '../middleware.js';
import { parseTicketUpload } from '../ticketUpload.js';
import { canTransition, availableActions, STATUSES, CATEGORIES, PRIORITIES, DEPARTMENTS } from '../workflow.js';
import { createHash } from 'node:crypto';
import { ticketResolution, monitorTickets, monitoringRequested } from '../ticketResolution.js';
import { ACTIVE_TICKETS, lockActiveTicket } from '../ticketRetention.js';
import { objectBody, ticketId, pagination, resultPagination, queryText, dateFilter } from '../requestValidation.js';

const router = Router();
router.use(requireAuth);
router.use(asyncHandler(attachTicketAccess(db)));
router.param('id', ticketId);

// Join tickets with creator/assignee/completer names and attach the current user's allowed actions.
const selectTicket = ({ legacyRouting = false } = {}) => `
  SELECT t.*,
         (SELECT MAX(e.created_at) FROM ticket_events e WHERE e.ticket_id = t.id AND
           ((e.action = 'complete' AND e.to_status = 'Done') OR
            (e.action = 'close' AND e.to_status = 'Closed' AND e.from_status NOT IN ('Done', 'Closed')))) AS completion_event_at,
         ${db.routingAvailable && !legacyRouting ? 'sc.name' : 'NULL'} AS system_category_name,
         c.name AS created_by_name,
         a.name AS assigned_to_name,
         d.name AS completed_by_name,
         att.name AS attachment_name, att.mime_type AS attachment_mime_type,
         att.size AS attachment_size,
         EXISTS (SELECT 1 FROM ticket_events removal WHERE removal.ticket_id = t.id AND removal.action = 'admin_delete') AS removed,
         (SELECT count(*) FROM ticket_comments cc WHERE cc.ticket_id = t.id) AS comment_count
  FROM tickets t
  ${db.routingAvailable && !legacyRouting ? 'LEFT JOIN system_categories sc ON sc.id = t.system_category_id' : ''}
  JOIN users c ON c.id = t.created_by
  LEFT JOIN users a ON a.id = t.assigned_to
  LEFT JOIN users d ON d.id = t.completed_by
  LEFT JOIN ticket_attachments att ON att.ticket_id = t.id
`;

async function decorate(ticket, user) {
  const attachment = ticket.attachment_name !== null && ticket.attachment_name !== undefined
    ? { name: ticket.attachment_name, mime_type: ticket.attachment_mime_type, size: ticket.attachment_size } : null;
  return {
    ...ticket,
    assignment_preview: ticket.assigned_to_name || queueLabel(ticket.routing_queue),
    resolution_monitor: ticket.resolution_monitor || ticketResolution(ticket),
    actions: ticket.removed ? [] : availableActions(ticket, user),
    attachment: attachment ? { ...attachment, url: `/api/tickets/${ticket.id}/attachment` } : null,
    comment_count: ticket.comment_count || 0,
    removed: Boolean(ticket.removed),
  };
}

const logEvent = db.prepare(
  `INSERT INTO ticket_events (ticket_id, action, from_status, to_status, actor_id, note)
   VALUES (?, ?, ?, ?, ?, ?)`
);

// Build the WHERE clause shared by the list and export endpoints.
// Users see submitted/assigned tickets; existing personnel/admin retain all-ticket access.
// Filters: status, category, q (text search), from/to (YYYY-MM-DD, on created_at).
function buildFilters(req) {
  const systemCategory = queryText(req.query.system_category, 'system_category', 100);
  if (systemCategory || req.query.queue) requireRouting(db);
  const focusedId = queryText(req.query.ticket_id, 'ticket_id', 20);
  if (focusedId && (!/^[1-9]\d*$/.test(focusedId) || !Number.isSafeInteger(Number(focusedId)))) throw Object.assign(new Error('Invalid ticket ID.'), { status: 400 });
  const status = queryText(req.query.status, 'status', 30);
  const category = queryText(req.query.category, 'category');
  const q = queryText(req.query.q, 'q');
  const from = dateFilter(req.query.from, 'from');
  const to = dateFilter(req.query.to, 'to');
  if (status && !STATUSES.includes(status)) throw Object.assign(new Error('Invalid ticket status.'), { status: 400 });
  const includeRemoved = req.query.include_removed === '1';
  if (includeRemoved && !isTicketSuperAdmin(req.user)) throw Object.assign(new Error('Administrator access required.'), { status: 403 });
  const access = ticketScope(req.user);
  const clauses = [...(includeRemoved ? [] : [ACTIVE_TICKETS]), access.clause];
  const params = [...access.params];

  // Explicit tabs distinguish requests submitted by the user from assigned work.
  if (req.query.assigned === '1' && !isSystemFocal(req.user)) {
    clauses.push('t.assigned_to = ?'); params.push(req.user.id);
  } else if (req.query.mine === '1') {
    clauses.push('t.created_by = ?'); params.push(req.user.id);
  }
  if (systemCategory) { clauses.push('t.system_category_id = ?'); params.push(systemCategory); }
  if (req.query.queue) {
    if (!isTicketSuperAdmin(req.user)) throw error(403, 'Administrator access required.');
    if (!['admin_triage','oebt_admin'].includes(req.query.queue)) throw error(400, 'Invalid queue.');
    clauses.push('t.assigned_to IS NULL AND t.routing_queue = ?'); params.push(req.query.queue);
  }
  if (focusedId) { clauses.push('t.id = ?'); params.push(Number(focusedId)); }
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

router.get('/', async (req, res) => {
  const { where, params } = buildFilters(req);
  const requested = pagination(req.query);
  if (monitoringRequested(req.query)) {
    const now = Date.now();
    const matching = monitorTickets(await db.prepare(`${selectTicket()} ${where}`).all(...params), req.query, now);
    const pageInfo = resultPagination(requested, matching.length);
    const scope = buildFilters({ user: req.user, query: { mine: req.query.mine, assigned: req.query.assigned, include_removed: req.query.include_removed } });
    const categories = await db.prepare(`SELECT DISTINCT t.category FROM tickets t ${scope.where} ORDER BY t.category`).all(...scope.params);
    const rows = matching.slice(pageInfo.offset, pageInfo.offset + pageInfo.limit);
    return res.json({ tickets: await Promise.all(rows.map(t => decorate(t, req.user))),
      pagination: { page: pageInfo.page, limit: pageInfo.limit, total: matching.length, pages: pageInfo.pages },
      monitoring: { as_of: new Date(now).toISOString(), categories: categories.map(r => r.category).filter(Boolean), system_categories_available: db.routingAvailable } });
  }
  const { total } = await db.prepare(`SELECT count(*) AS total FROM tickets t ${where}`).get(...params);
  const { page, limit, offset, pages } = resultPagination(requested, total);
  const rows = await db
    .prepare(`${selectTicket()} ${where} ORDER BY t.id DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset);

  res.json({ tickets: await Promise.all(rows.map((t) => decorate(t, req.user))), pagination: { page, limit, total, pages } });
});

// Download the (filtered) ticket list as a spreadsheet-friendly CSV.
router.get('/export.csv', async (req, res) => {
  const { where, params } = buildFilters(req);
  let rows = await db.prepare(`${selectTicket()} ${where} ORDER BY t.id`).all(...params);
  const monitoring = monitoringRequested(req.query);
  if (monitoring) rows = monitorTickets(rows, req.query);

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
    ['System Category', 'system_category_name'],
    ['Routing queue', 'routing_queue'],
  ];
  if (monitoring) {
    columns.push(['Requested at (Asia/Kuching)', 'monitor_requested'], ['Verified resolved at (Asia/Kuching)', 'monitor_resolved'],
      ['Resolution duration (days)', 'monitor_days'], ['Resolution duration (exact)', 'monitor_duration'],
      ['Allowed resolution (days)', 'monitor_allowed'], ['Resolution indicator', 'monitor_indicator'],
      ['Resolution deadline (Asia/Kuching)', 'monitor_deadline'], ['Resolution data limitation', 'monitor_limitation']);
    rows = rows.map(row => ({ ...row, monitor_requested: row.resolution_monitor.requested_at, monitor_resolved: row.resolution_monitor.resolved_at,
      monitor_days: row.resolution_monitor.elapsed_days, monitor_duration: row.resolution_monitor.duration,
      monitor_allowed: row.resolution_monitor.allowed_days, monitor_indicator: `${row.resolution_monitor.indicator.toUpperCase()} — ${row.resolution_monitor.label}`,
      monitor_deadline: row.resolution_monitor.deadline_at, monitor_limitation: row.resolution_monitor.limitation }));
  }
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

async function loadVisibleTicket(req, res) {
  const ticket = await db.prepare(`${selectTicket()} WHERE t.id = ?`).get(req.params.id);
  const removed = ticket?.removed;
  if (!ticket || (removed && !isTicketSuperAdmin(req.user))) {
    res.status(404).json({ error: 'Ticket not found.' });
    return null;
  }
  ticket.removed = Boolean(removed);
  if (!canViewTicket(ticket, req.user)) {
    res.status(403).json({ error: 'You can only view tickets you submitted or are assigned to you.' });
    return null;
  }
  return ticket;
}

router.get('/:id', async (req, res) => {
  const ticket = await loadVisibleTicket(req, res);
  if (ticket) res.json({ ticket: await decorate(ticket, req.user) });
});

// Attachments follow the ticket's access rules; they are never public files.
router.get('/:id/attachment', async (req, res) => {
  const ticket = await loadVisibleTicket(req, res);
  if (!ticket) return;
  const attachment = await db.prepare('SELECT name, mime_type, data FROM ticket_attachments WHERE ticket_id = ?').get(ticket.id);
  if (!attachment) return res.status(404).json({ error: 'Attachment not found.' });
  res.set({
    'Content-Type': attachment.mime_type,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, no-store',
    'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(attachment.name).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())}`,
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'self'",
  });
  res.send(attachment.data);
});

// Full activity history for one ticket, oldest first.
router.get('/:id/history', async (req, res) => {
  const ticket = await loadVisibleTicket(req, res);
  if (!ticket) return;
  const events = await db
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

// Comments follow the same ownership and staff visibility rules as tickets.
const SELECT_COMMENT = `SELECT c.id, c.ticket_id, c.author_id, c.body, c.created_at,
  u.name AS author_name, u.role AS author_role FROM ticket_comments c
  JOIN users u ON u.id = c.author_id`;

router.get('/:id/comments', async (req, res) => {
  const ticket = await loadVisibleTicket(req, res);
  if (!ticket) return;
  res.set('Cache-Control', 'private, no-store');
  res.json({ comments: await db.prepare(`${SELECT_COMMENT} WHERE c.ticket_id = ? ORDER BY c.id`).all(ticket.id) });
});

router.post('/:id/comments', objectBody, async (req, res) => {
  const ticket = await loadVisibleTicket(req, res);
  if (!ticket) return;
  const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
  if (!body || body.length > 5000) return res.status(400).json({ error: 'Comments must contain 1 to 5000 characters.' });
  const id = await db.transaction(async () => {
    const current = await lockActiveTicket(db, ticket.id);
    if (!canViewTicket(current, await ticketUser(db, req.user))) throw error(403, 'Ticket access has changed.');
    const { lastInsertRowid } = await db.prepare('INSERT INTO ticket_comments (ticket_id, author_id, body) VALUES (?, ?, ?)')
      .run(ticket.id, req.user.id, body);
    await logEvent.run(ticket.id, 'comment', current.status, current.status, req.user.id, body);
    await db.prepare("UPDATE tickets SET updated_at = datetime('now') WHERE id = ?").run(ticket.id);
    return lastInsertRowid;
  })();
  res.status(201).json({ comment: await db.prepare(`${SELECT_COMMENT} WHERE c.id = ?`).get(id) });
});

// Create a ticket. Any authenticated user may submit an inquiry/request.
router.post('/', parseTicketUpload, objectBody, async (req, res) => {
  const legacySubmission = req.ticketSubmissionFallback || !await submissionRoutingAvailable(db);
  const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
  const description = typeof req.body?.description === 'string' ? req.body.description.trim() : '';
  const requestedDepartment = req.body?.department || req.user.department || '';
  const department = typeof requestedDepartment === 'string'
    ? DEPARTMENTS.find((value) => value.toLowerCase() === requestedDepartment.trim().toLowerCase()) || requestedDepartment
    : requestedDepartment;
  const category = req.body?.category || '';
  const priority = req.body?.priority || 'Medium';
  const systemCategoryId = legacySubmission ? undefined : req.body?.system_category_id;
  if (['assigned_to', 'routing_queue', 'primary_focal_id', 'backup_focal_id'].some(key => Object.hasOwn(req.body, key))) {
    throw error(400, 'Assignment is managed by the server.');
  }
  if (!legacySubmission) {
    if (typeof systemCategoryId !== 'string' || !systemCategoryId || systemCategoryId.length > 100) throw error(400, 'System Category is required.');
    if (isSystemFocal(req.user) && !req.user.ticketing_access.system_ids.includes(systemCategoryId)) throw error(403, 'Choose a system within your focal scope.');
  }

  if (!title || title.length > 200 || !description || description.length > 20000) {
    return res.status(400).json({ error: 'Title must contain 1–200 characters and description 1–20000 characters.' });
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
  const submissionKey = req.get('Idempotency-Key');
  if (submissionKey && !/^[a-zA-Z0-9_-]{16,100}$/.test(submissionKey)) {
    return res.status(400).json({ error: 'Invalid submission key.' });
  }
  const payloadHash = createHash('sha256').update(JSON.stringify({ title, description, department, category, priority, system_category_id: systemCategoryId,
    attachment: req.file ? { name: req.file.originalname, mime: req.file.mimetype,
      sha256: createHash('sha256').update(req.file.buffer).digest('hex') } : null })).digest('hex');
  let replay = false;

  let id;
  try {
    id = await db.transaction(async () => {
      if (submissionKey) {
        if (db.kind === 'postgres') await db.prepare('SELECT pg_advisory_xact_lock(hashtext(?))').get(`submit:${req.user.id}:${submissionKey}`);
        const receipt = await db.prepare('SELECT ticket_id, payload_hash FROM submission_receipts WHERE user_id = ? AND submission_key = ?').get(req.user.id, submissionKey);
        if (receipt) {
          if (receipt.payload_hash !== payloadHash) throw Object.assign(new Error('Submission key was already used for different ticket details.'), { code: 'TICKET_CONFLICT' });
          replay = true;
          await lockActiveTicket(db, receipt.ticket_id);
          return receipt.ticket_id;
        }
      }
      // Restore the original insert when routing is absent. Never reference
      // optional columns or manufacture a category/focal assignment in this mode.
      const route = legacySubmission ? null : (await activeCategoryRoute(db, systemCategoryId)).route;
      const info = legacySubmission
        ? await db.prepare(`INSERT INTO tickets (title, description, department, category, priority, created_by)
           VALUES (?, ?, ?, ?, ?, ?)`).run(title, description, department, category, priority, req.user.id)
        : await db
        .prepare(
          `INSERT INTO tickets (title, description, department, category, priority, created_by, system_category_id, assigned_to, routing_queue)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(title, description, department, category, priority, req.user.id, systemCategoryId, route.assigned_to, route.routing_queue);
      await logEvent.run(info.lastInsertRowid, 'submit', null, 'New', req.user.id, null);
      if (route) await recordAssignment(db, { id: info.lastInsertRowid, title, status: 'New', assigned_to: null, routing_queue: null }, route, req.user.id,
        route.routing_issue ? `Automatic category routing: ${route.routing_issue}` : 'Automatic category routing');
      if (req.file) {
        await db.prepare('INSERT INTO ticket_attachments (ticket_id, name, mime_type, size, data) VALUES (?, ?, ?, ?, ?)')
          .run(info.lastInsertRowid, req.file.originalname, req.file.mimetype, req.file.size, req.file.buffer);
      }
      if (submissionKey) await db.prepare('INSERT INTO submission_receipts(user_id, submission_key, payload_hash, ticket_id) VALUES (?, ?, ?, ?)').run(req.user.id, submissionKey, payloadHash, info.lastInsertRowid);
      return info.lastInsertRowid;
    })();

  } catch (error) {
    if (req.file?.mimetype === 'application/pdf'
        && (error.constraint === 'ticket_attachments_mime_type_check' || error.code === 'SQLITE_CONSTRAINT_CHECK')) {
      return res.status(503).json({ error: 'PDF storage is not enabled yet. Your ticket was not submitted. Contact an admin or attach a JPEG/PNG image.' });
    }
    throw error;
  }

  const ticket = await db.prepare(`${selectTicket({ legacyRouting: legacySubmission })} WHERE t.id = ?`).get(id);
  let routingWarning = null;
  if (ticket.system_category_id === 'project-hub' && !ticket.assigned_to) {
    const assignment = await db.prepare("SELECT note FROM ticket_events WHERE ticket_id = ? AND action = 'assignment' ORDER BY id DESC LIMIT 1").get(id);
    try { routingWarning = JSON.parse(assignment?.note)?.routing_issue || null; } catch { /* Legacy assignment notes are free text. */ }
  }
  res.status(replay ? 200 : 201).json({ ticket: await decorate(ticket, req.user), replayed: replay, routing_warning: routingWarning,
    submission_mode: legacySubmission ? 'admin_triage' : 'system_focal' });
});

// Explicit confirmed administrator removal hides a ticket; physical data and
// history remain retained, and administrators can still inspect it by ID.
router.delete('/:id', async (req, res) => {
  if (!isTicketSuperAdmin(req.user)) return res.status(403).json({ error: 'Tickets are retained; you cannot delete them.' });
  if (req.body?.confirm !== true) return res.status(409).json({ error: 'Tickets are retained permanently. Explicitly confirm administrator removal to hide this ticket; its records will be preserved.' });
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (!reason || reason.length > 5000) return res.status(400).json({ error: 'Provide a removal reason of 1 to 5000 characters.' });
  await db.transaction(async () => {
    await assertAdmin(db, req.user.id);
    const ticket = await lockActiveTicket(db, req.params.id);
    await logEvent.run(ticket.id, 'admin_delete', ticket.status, ticket.status, req.user.id, reason);
  })();
  res.json({ removed: true, retained: true });
});

// Administrator override: category mappings affect future submissions; existing tickets change explicitly.
router.post('/:id/assign', objectBody, async (req, res) => {
  requireRouting(db);
  const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
  if (!reason || reason.length > 5000) throw error(400, 'Provide a reassignment reason (1–5000 characters).');
  await db.transaction(async () => {
    await assertAdmin(db, req.user.id);
    const ticket = await lockActiveTicket(db, req.params.id);
    const assignee = await eligibleFocal(db, req.body.assigned_to);
    if (assignee) {
      const target = await ticketUser(db, assignee);
      if (isSystemFocal(target) && !canViewTicket(ticket, target)) throw error(400, 'The selected focal person cannot access this system. Update the system category configuration first.');
      if (ticket.system_category_id && !isTicketSuperAdmin(target) && !isSystemFocal(target)) {
        throw error(400, 'Configure this person as an authorized focal for the system before assigning a classified ticket.');
      }
    }
    const queue = assignee ? null : req.body.routing_queue;
    if (!assignee && !['admin_triage','oebt_admin'].includes(queue)) throw error(400, 'Select a fallback queue.');
    if (ticket.assigned_to === (assignee?.id ?? null) && ticket.routing_queue === queue) return;
    await recordAssignment(db, ticket, { assigned_to: assignee?.id ?? null, routing_queue: queue }, req.user.id, reason);
  })();
  res.json({ ticket: await decorate(await db.prepare(`${selectTicket()} WHERE t.id = ?`).get(req.params.id), req.user) });
});

// Apply a lifecycle action: acknowledge | start | complete | close | reopen.
// Optional body: { note } — stored in the activity log; for "complete" it is
// also saved as the ticket's resolution note.
router.post('/:id/:action', objectBody, async (req, res) => {
  const { id, action } = req.params;
  const ticket = await db.prepare('SELECT * FROM tickets WHERE id = ?').get(id);
  if (!ticket) return res.status(404).json({ error: 'Ticket not found.' });

  const verdict = canTransition(action, ticket, req.user);
  if (!verdict.ok) return res.status(verdict.status).json({ error: verdict.message });

  if (req.body.note !== undefined && (typeof req.body.note !== 'string' || req.body.note.length > 5000)) {
    return res.status(400).json({ error: 'Resolution notes must be text of at most 5000 characters.' });
  }
  const note = req.body.note?.trim() || null;

  // When personnel acknowledges an unassigned ticket, assign it to them.
  const shouldAssign =
    action === 'acknowledge' && !ticket.assigned_to && (req.user.role !== 'user' || isSystemFocal(req.user));

  await db.transaction(async () => {
    const current = await lockActiveTicket(db, id);
    const currentVerdict = canTransition(action, current, await ticketUser(db, req.user));
    if (!currentVerdict.ok) throw error(currentVerdict.status, currentVerdict.message);
    if (!current || current.status !== ticket.status || current.assigned_to !== ticket.assigned_to) {
      const error = new Error('Ticket changed during update. Please refresh and try again.');
      error.code = 'TICKET_CONFLICT';
      throw error;
    }
    // Persist status and resolution fields together under the existing row lock.
    // One UPDATE avoids an extra round trip and an intermediate audit snapshot.
    const fields = ['status = ?', 'assigned_to = COALESCE(?, assigned_to)', "updated_at = datetime('now')"];
    const values = [verdict.to, shouldAssign ? req.user.id : null];
    if (db.routingAvailable) {
      fields.push('routing_queue = CASE WHEN CAST(? AS INTEGER) IS NOT NULL THEN NULL ELSE routing_queue END');
      values.push(shouldAssign ? req.user.id : null);
    }
    if (action === 'complete') {
      fields.push("completed_at = datetime('now')", 'completed_by = ?', 'resolution_note = ?');
      values.push(req.user.id, note);
    } else if (action === 'close' && !current.completed_at) {
      fields.push("completed_at = datetime('now')", 'completed_by = ?', 'resolution_note = COALESCE(?, resolution_note)');
      values.push(req.user.id, note);
    } else if (action === 'reopen') {
      fields.push('completed_at = NULL', 'completed_by = NULL', 'resolution_note = NULL');
    }
    await db.prepare(`UPDATE tickets SET ${fields.join(', ')} WHERE id = ?`).run(...values, id);

    const event = await logEvent.run(id, action, ticket.status, verdict.to, req.user.id, note);
    await notifyTicket(db, { eventId: event.lastInsertRowid, ticketId: ticket.id, userId: ticket.created_by, kind: 'status', message: `Ticket #${ticket.id}: ${ticket.status} → ${verdict.to}` });
    if (shouldAssign) await recordAssignment(db, { ...current, status: verdict.to }, { assigned_to: req.user.id, routing_queue: null }, req.user.id, 'Assigned on acknowledgment');
  })();

  const updated = await db.prepare(`${selectTicket()} WHERE t.id = ?`).get(id);
  res.json({ ticket: await decorate(updated, req.user) });
});

export default router;
