import { PROJECT_HUB_FOCAL_EMAIL, isProjectHubCategory, isTicketSuperAdmin, ticketVisible, ticketUser } from './ticketAccess.js';
import { randomUUID } from 'node:crypto';

export const queueLabel = queue => queue === 'oebt_admin' ? 'OEBT Admin queue' : 'Unassigned / Admin Triage';
export const error = (status, message) => Object.assign(new Error(message), { status });
export function requireRouting(db) {
  if (!db.routingAvailable) throw Object.assign(error(503, 'System category routing is unavailable. Tickets can be submitted for Admin Triage; category configuration requires the approved routing schema.'), { code: 'SYSTEM_CATEGORY_SCHEMA_REQUIRED' });
}
export async function assertAdmin(db, id) {
  const actor = await db.prepare(`SELECT role FROM users WHERE id = ? AND status = 'active' AND deleted_at IS NULL${db.kind === 'postgres' ? ' FOR UPDATE' : ''}`).get(id);
  if (actor?.role !== 'admin' || !isTicketSuperAdmin(await ticketUser(db, { id }))) throw error(403, 'Active administrator access required.');
}
export async function eligibleFocal(db, id) {
  if (id === null) return null;
  if (!Number.isSafeInteger(id) || id <= 0) throw error(400, 'Select a focal person from the active user directory.');
  const user = await db.prepare(`SELECT id, name FROM users WHERE id = ? AND status = 'active' AND deleted_at IS NULL${db.kind === 'postgres' ? ' FOR SHARE' : ''}`).get(id);
  if (!user) throw error(400, 'Focal person must be an active directory user.');
  return user;
}
export async function categoryRoute(db, category) {
  // Project Hub must never silently route to a same-name account, stale mapping,
  // or another system's backup. Keep the configured ID as the source of assignment.
  if (isProjectHubCategory(category)) {
    const matches = await db.prepare(`SELECT id, name FROM users WHERE LOWER(email) = ?
      AND status = 'active' AND deleted_at IS NULL`).all(PROJECT_HUB_FOCAL_EMAIL);
    const focal = matches.length === 1 ? matches[0] : null;
    if (focal && focal.id === category.primary_focal_id
        && ticketVisible({ system_category_id: category.id }, await ticketUser(db, focal))) {
      return { assigned_to: focal.id, assigned_to_name: focal.name, routing_queue: null, assignment_preview: focal.name };
    }
    const routingIssue = !focal
      ? 'Project Hub requires one active Isaac account (isaac@lenog.com.my). An administrator must review the directory.'
      : 'Project Hub primary focal mapping does not match Isaac. An administrator must review System Categories.';
    return { assigned_to: null, assigned_to_name: null, routing_queue: 'admin_triage',
      routing_issue: routingIssue, assignment_preview: `${queueLabel('admin_triage')} — ${routingIssue}` };
  }
  for (const id of [category.primary_focal_id, category.backup_focal_id]) {
    if (id === null) continue;
    const focal = await db.prepare("SELECT id, name FROM users WHERE id = ? AND status = 'active' AND deleted_at IS NULL").get(id);
    if (focal && ticketVisible({ system_category_id: category.id }, await ticketUser(db, focal))) return { assigned_to: focal.id, assigned_to_name: focal.name, routing_queue: null, assignment_preview: focal.name };
  }
  return { assigned_to: null, assigned_to_name: null, routing_queue: category.default_queue, assignment_preview: queueLabel(category.default_queue) };
}
export async function activeCategoryRoute(db, id) {
  requireRouting(db);
  if (typeof id !== 'string' || !id || id.length > 100) throw error(400, 'System Category is required.');
  const category = await db.prepare(`SELECT * FROM system_categories WHERE id = ? AND active = 1${db.kind === 'postgres' ? ' FOR SHARE' : ''}`).get(id);
  if (!category) throw error(400, 'Choose an active System Category.');
  return { category, route: await categoryRoute(db, category) };
}
export function canViewTicket(ticket, user) {
  return ticketVisible(ticket, user);
}
// Called in the same transaction as its ticket event. Retry receipts return before here.
export async function notifyTicket(db, { eventId, ticketId, userId, kind, message }) {
  if (!userId || !db.routingAvailable) return;
  const prefs = await db.prepare('SELECT assignment, status FROM ticket_notification_preferences WHERE user_id = ?').get(userId);
  if (prefs && !prefs[kind]) return;
  await db.prepare(`INSERT INTO ticket_notifications(id,user_id,ticket_id,event_id,kind,message)
    VALUES (?,?,?,?,?,?) ON CONFLICT(user_id,event_id,kind) DO NOTHING`)
    .run(randomUUID(), userId, ticketId, eventId, kind, message);
}
export async function recordAssignment(db, ticket, route, actorId, reason) {
  const note = JSON.stringify({ reason, before: { assigned_to: ticket.assigned_to, routing_queue: ticket.routing_queue },
    after: { assigned_to: route.assigned_to, routing_queue: route.routing_queue },
    ...(route.routing_issue ? { routing_issue: route.routing_issue } : {}) });
  if (db.routingAvailable) {
    await db.prepare("UPDATE tickets SET assigned_to = ?, routing_queue = ?, updated_at = datetime('now') WHERE id = ?")
      .run(route.assigned_to, route.routing_queue, ticket.id);
  } else {
    await db.prepare("UPDATE tickets SET assigned_to = ?, updated_at = datetime('now') WHERE id = ?")
      .run(route.assigned_to, ticket.id);
  }
  const event = await db.prepare('INSERT INTO ticket_events(ticket_id,action,from_status,to_status,actor_id,note) VALUES (?,?,?,?,?,?)')
    .run(ticket.id, 'assignment', ticket.status, ticket.status, actorId, note);
  if (ticket.assigned_to !== route.assigned_to) await notifyTicket(db, { eventId: event.lastInsertRowid, ticketId: ticket.id,
    userId: route.assigned_to, kind: 'assignment', message: `Ticket #${ticket.id} assigned to you: ${ticket.title}` });
}

// Reused from the tested multi-system focal implementation. Mapping changes
// never rewrite shared account roles or previously submitted tickets.
export async function saveCategory(db, actorId, id, config, existingId = true) {
  const { name, active, primary_focal_id, backup_focal_id, default_queue } = config;
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 100 || typeof active !== 'boolean'
      || !['admin_triage', 'oebt_admin'].includes(default_queue)) throw error(400, 'Provide a category name, active flag and valid fallback queue.');
  if (primary_focal_id != null && primary_focal_id === backup_focal_id) throw error(400, 'Primary and backup focal persons must differ.');
  await db.transaction(async () => {
    await assertAdmin(db, actorId);
    await eligibleFocal(db, primary_focal_id ?? null);
    await eligibleFocal(db, backup_focal_id ?? null);
    const before = await db.prepare(`SELECT * FROM system_categories WHERE id = ?${db.kind === 'postgres' ? ' FOR UPDATE' : ''}`).get(id);
    if (existingId && !before) throw error(404, 'System category not found.');
    if (!existingId && before) throw error(409, 'System category already exists. Edit its configuration instead.');
    const duplicate = await db.prepare('SELECT id FROM system_categories WHERE LOWER(name) = LOWER(?) AND id <> ?').get(name.trim(), id);
    if (duplicate) throw error(409, 'A category with that name already exists.');
    const after = { id, name: name.trim(), active: active ? 1 : 0, primary_focal_id: primary_focal_id ?? null,
      backup_focal_id: backup_focal_id ?? null, default_queue };
    const scopedUsers = [];
    // Revoking the last membership must not restore broad legacy staff access.
    for (const focalId of new Set([before?.primary_focal_id, before?.backup_focal_id, after.primary_focal_id, after.backup_focal_id].filter(Boolean))) {
      const updated = await db.prepare("UPDATE users SET ticketing_scope = 'system_focal' WHERE id = ? AND ticketing_scope = 'legacy'").run(focalId);
      if (updated.changes) scopedUsers.push(focalId);
    }
    if (scopedUsers.length) {
      const { total } = await db.prepare(`SELECT count(*) AS total FROM users u WHERE u.role = 'admin' AND u.status = 'active'
        AND u.deleted_at IS NULL AND LOWER(u.email) <> 'isaac@lenog.com.my' AND u.ticketing_scope <> 'system_focal'
        AND (u.ticketing_scope = 'super_admin' OR NOT EXISTS (SELECT 1 FROM system_categories c WHERE c.primary_focal_id = u.id OR c.backup_focal_id = u.id))`).get();
      if (!total) throw error(409, 'Retain at least one authorized OEBT Super Admin before configuring an Admin as a System Focal.');
    }
    if (before && JSON.stringify(before) === JSON.stringify(after) && !scopedUsers.length) return;
    await db.prepare(`INSERT INTO system_categories(id,name,active,primary_focal_id,backup_focal_id,default_queue) VALUES (?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, active=excluded.active, primary_focal_id=excluded.primary_focal_id,
      backup_focal_id=excluded.backup_focal_id, default_queue=excluded.default_queue`)
      .run(id, after.name, after.active, after.primary_focal_id, after.backup_focal_id, after.default_queue);
    await db.prepare('INSERT INTO system_category_events(id,category_id,actor_id,before_config,after_config) VALUES (?,?,?,?,?)')
      .run(randomUUID(), id, actorId, before ? JSON.stringify(before) : null, JSON.stringify({ ...after, ...(scopedUsers.length ? { scoped_users: scopedUsers } : {}) }));
  })();
}
