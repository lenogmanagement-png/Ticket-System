import { routingConfigurationUnavailable } from './routingAvailability.js';
// Ticketing permissions are independent of the shared account role. Category
// membership is defined once, by the existing primary/backup focal mappings.
export const PROJECT_HUB_FOCAL_EMAIL = 'isaac@lenog.com.my';
// Admin-created categories can have UUID keys. Recognize the exact supported
// Project Hub labels without changing saved keys or granting other memberships.
export const isProjectHubCategory = category => category?.id === 'project-hub'
  || ['project hub', 'project hub system'].includes(category?.name?.trim().toLowerCase().replace(/\s+/g, ' '));
export const isSystemFocal = user => user?.ticketing_access?.mode === 'system_focal';
export const isTicketSuperAdmin = user => user?.ticketing_access
  ? user.ticketing_access.mode === 'super_admin' : user?.role === 'admin';
export function ticketVisible(ticket, user) {
  if (isSystemFocal(user)) return user.ticketing_access.system_ids.includes(ticket.system_category_id);
  if (user?.ticketing_access?.mode === 'unavailable') return false;
  return user.role !== 'user' || ticket.created_by === user.id || ticket.assigned_to === user.id;
}
export function ticketScope(user, { report = false, alias = 't' } = {}) {
  if (isSystemFocal(user)) {
    const ids = user.ticketing_access.system_ids;
    return { clause: ids.length ? `${alias}.system_category_id IN (${ids.map(() => '?').join(',')})` : '1 = 0', params: [...ids] };
  }
  if (user?.ticketing_access?.mode === 'unavailable') return { clause: '1 = 0', params: [] };
  if (user.role === 'user') return { clause: report ? `${alias}.created_by = ?` : `(${alias}.created_by = ? OR ${alias}.assigned_to = ?)`, params: report ? [user.id] : [user.id, user.id] };
  return { clause: '1 = 1', params: [] };
}
export async function resolveTicketAccess(db, user) {
  if (!user) return null;
  const stored = await db.prepare(`SELECT id, role, email${db.ticketScopeAvailable ? ', ticketing_scope' : ''}
    FROM users WHERE id = ? AND status = 'active' AND deleted_at IS NULL`).get(user.id);
  if (!stored) throw Object.assign(new Error('Account access changed.'), { status: 403 });
  if (db.ticketScopeAvailable && !['legacy','system_focal','super_admin'].includes(stored.ticketing_scope)) throw Object.assign(new Error('Ticketing scope configuration is invalid.'), { status: 503 });
  const memberships = db.categoryRoutingAvailable || db.routingAvailable
    ? await db.prepare('SELECT id, name FROM system_categories WHERE primary_focal_id = ? OR backup_focal_id = ? ORDER BY id').all(user.id, user.id) : [];
  // The admin role is the OEBT Super Admin: it is never narrowed by focal scope,
  // category membership or the Project Hub email fallback.
  const admin = stored.role === 'admin';
  // The requested existing identity fails closed even before its scope migration.
  // Routing itself always uses category configuration, never this email fallback.
  const requestedFocal = !admin && stored.email.toLowerCase() === PROJECT_HUB_FOCAL_EMAIL;
  const focal = !admin && (requestedFocal || stored.ticketing_scope === 'system_focal' || memberships.length > 0);
  const mode = admin ? 'super_admin' : focal ? 'system_focal' : stored.role === 'personnel' ? 'management' : 'requester';
  const systems = focal ? memberships.filter(c => !requestedFocal || isProjectHubCategory(c)) : [];
  return { mode, account_role: stored.role, system_ids: systems.map(c => c.id), systems, can_manage_categories: mode === 'super_admin', can_reassign: mode === 'super_admin', setup_pending: focal && !db.routingAvailable };
}
export async function ticketUser(db, user) {
  const access = await resolveTicketAccess(db, user);
  return { ...user, role: access.account_role, ticketing_access: access };
}
export async function clientTicketAccess(db, user) {
  try { return await resolveTicketAccess(db, user); }
  catch { return { mode: 'unavailable', system_ids: [], systems: [], can_manage_categories: false, can_reassign: false }; }
}
export const attachTicketAccess = db => async (req, _res, next) => {
  try { req.user = await ticketUser(db, req.user); }
  catch (cause) {
    if (cause.status === 403) throw cause;
    // A still-authenticated employee may create an unclassified triage ticket
    // during an optional configuration outage. Never relax read/action access.
    if (req.method === 'POST' && req.baseUrl === '/api/tickets' && req.path === '/'
        && routingConfigurationUnavailable(cause)) {
      req.ticketSubmissionFallback = true;
      req.user = { ...req.user, ticketing_access: { mode: 'requester', system_ids: [], systems: [],
        can_manage_categories: false, can_reassign: false, setup_pending: true } };
      return next();
    }
    throw Object.assign(new Error('Ticketing permissions are temporarily unavailable. Contact an administrator.'), { status: 503, code: 'TICKET_SCOPE_UNAVAILABLE', cause });
  }
  next();
};
