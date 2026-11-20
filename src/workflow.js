import { isSystemFocal, isTicketSuperAdmin, ticketVisible } from './ticketAccess.js';
// Central definition of the ticket lifecycle and who may perform each transition.
//
// Lifecycle:
//   New ──(acknowledge)──▶ Acknowledged ──(start)──▶ In Progress ──(complete)──▶ Done ──(close)──▶ Closed
//
// Who can do what:
//   - user:      creates tickets; may close their OWN unclassified ticket once Done
//   - personnel: ("Management") retains the legacy unclassified lifecycle;
//                classified processing requires explicit system-focal scope
//   - admin:     acknowledge / start / complete / reopen any ticket, close any ticket
//                at any stage, and manage/approve user accounts

export const STATUSES = ['New', 'Acknowledged', 'In Progress', 'Done', 'Closed'];

// The 'personnel' role is shown to people as "management".
export const ROLE_LABELS = { user: 'User', personnel: 'Management', admin: 'Admin' };

// action -> { from: <required current status(es)>, to: <next status>, roles: [...] }
export const TRANSITIONS = {
  acknowledge: { from: ['New'],          to: 'Acknowledged', roles: ['personnel', 'admin'] },
  start:       { from: ['Acknowledged'], to: 'In Progress',  roles: ['personnel', 'admin'] },
  complete:    { from: ['In Progress'],  to: 'Done',         roles: ['personnel', 'admin'] },
  // Closing: the ticket owner may close once Done; an admin may close from any non-closed state.
  close:       { from: ['Done'],         to: 'Closed',       roles: ['user', 'personnel', 'admin'] },
  // Reopen lets an admin send a Closed or Done ticket back into the queue.
  reopen:      { from: ['Done', 'Closed'], to: 'In Progress', roles: ['personnel', 'admin'] },
};

/**
 * Decide whether `user` can apply `action` to `ticket`.
 * Returns { ok: true } or { ok: false, status, message }.
 */
export function canTransition(action, ticket, user) {
  const t = Object.hasOwn(TRANSITIONS, action) ? TRANSITIONS[action] : null;
  if (!t) return { ok: false, status: 400, message: `Unknown action "${action}".` };

  if (!ticketVisible(ticket, user)) return { ok: false, status: 403, message: 'Ticket is outside your permitted system scope.' };
  if (ticket.system_category_id && !isTicketSuperAdmin(user) && !isSystemFocal(user)) {
    return { ok: false, status: 403, message: 'Only an authorized system focal or Ticketing Admin may process a classified ticket.' };
  }
  const assignedFocal = ticket.assigned_to === user.id || isSystemFocal(user);
  if (!t.roles.includes(user.role) && !assignedFocal) {
    const role = ROLE_LABELS[user.role] || user.role;
    return { ok: false, status: 403, message: `Your role (${role}) cannot ${action} a ticket.` };
  }

  // Ordinary creators may close their own Done tickets; assigned focals follow the staff lifecycle.
  if (user.role === 'user' && !assignedFocal && ticket.created_by !== user.id) {
    return { ok: false, status: 403, message: 'You can only act on tickets you created.' };
  }

  // Reuse the tested focal lifecycle, but only after backend scope validation.
  const adminCloseAnytime =
    action === 'close' && (isTicketSuperAdmin(user) || isSystemFocal(user)) && ticket.status !== 'Closed';

  if (!t.from.includes(ticket.status) && !adminCloseAnytime) {
    return {
      ok: false,
      status: 409,
      message: `Cannot ${action} a ticket in status "${ticket.status}".`,
    };
  }

  return { ok: true, to: t.to };
}

/**
 * List the actions `user` is allowed to perform on `ticket` right now.
 * Used by the API so the frontend can show only the relevant buttons.
 */
export function availableActions(ticket, user) {
  return Object.keys(TRANSITIONS).filter((action) => canTransition(action, ticket, user).ok);
}

// Ticket classification options shown on the submit form and used by the dashboard.
// Older tickets may still carry earlier categories (General, Facilities, IT, …).
export const CATEGORIES = [
  'System Failure',
  'Bug Fix',
  'Communication Issue',
  'Resource/Manpower Issue',
  'Material/Stock Issue',
  'Equipment Issue',
  'Document/Record Issue',
  'Approval/Delay Issue',
  'Quality Issue',
  'HSE/Safety Concern',
  'IT/Connectivity Issue',
  'Vendor/Supplier Issue',
  'Customer/Internal Service Issue',
  'Cost/Waste Issue',
  'Improvement Opportunity',
  'Others',
];
export const PRIORITIES = ['Low', 'Medium', 'High'];
export const DEPARTMENTS = ['HR', 'Finance', 'Sales', 'Procurement', 'Project', 'Operation', 'Others'];
