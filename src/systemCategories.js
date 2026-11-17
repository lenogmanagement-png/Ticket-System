import { isTicketSuperAdmin, ticketVisible, ticketUser } from './ticketAccess.js';
import { randomUUID } from 'node:crypto';

export const queueLabel = queue => queue === 'oebt_admin' ? 'OEBT Admin queue' : 'Unassigned / Admin Triage';
export const error = (status, message) => Object.assign(new Error(message), { status });
export function requireRouting(db) {
  if (!db.routingAvailable) throw Object.assign(error(503, 'System category routing setup is pending. An administrator must apply the approved system category migration before new tickets can be submitted.'), { code: 'SYSTEM_CATEGORY_SCHEMA_REQUIRED' });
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
    after: { assigned_to: route.assigned_to, routing_queue: route.routing_queue } });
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
