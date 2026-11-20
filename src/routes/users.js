import { assertAdmin, requireRouting, eligibleFocal, saveCategory, error } from '../systemCategories.js';
import { PROJECT_HUB_FOCAL_EMAIL, resolveTicketAccess } from '../ticketAccess.js';
import { Router } from '../asyncRouter.js';
import db from '../runtimeDb.js';
import { requireRole } from '../middleware.js';
import { ticketId, objectBody } from '../requestValidation.js';
import { isProtectedAdmin, PROTECTED_ADMIN_MESSAGE, PROTECTED_PORTAL_IDENTITY } from '../protectedAdmin.js';

const router = Router();
router.use(requireRole('admin'));
router.param('id', ticketId);

const ROLES = ['user', 'personnel', 'admin'];
const STATUSES = ['active', 'rejected'];

const SELECT_USER = `
  SELECT u.id, u.name, u.email, u.role, u.status, u.created_at, u.reviewed_at,
         u.department, u.portal_user_id, u.portal_synced_at,
         r.name AS reviewed_by_name
  FROM users u
  LEFT JOIN users r ON r.id = u.reviewed_by
`;

const activeAdmins = async () =>
  (await db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active' AND deleted_at IS NULL").get()).n;

const denied = (status, error) => ({ status, body: { error } });
async function protectedAccount(user) {
  if (isProtectedAdmin(user)) return true;
  return Boolean(await db.prepare('SELECT 1 FROM sso_identities WHERE issuer = ? AND sub = ? AND user_id = ?')
    .get(PROTECTED_PORTAL_IDENTITY.issuer, PROTECTED_PORTAL_IDENTITY.sub, user.id));
}
const mutation = handler => async (req, res) => {
  const result = await db.transaction(async () => {
    // Serialize admin changes so concurrent requests cannot remove the last admin.
    if (db.kind === 'postgres') {
      await db.prepare("SELECT id FROM users WHERE role = 'admin' AND status = 'active' AND deleted_at IS NULL ORDER BY id FOR UPDATE").all();
    }
    // Authorization loaded before a lock wait can be stale. The request must
    // still belong to an active Admin once the serialized mutation starts.
    const actor = await db.prepare("SELECT role, status, deleted_at FROM users WHERE id = ?").get(req.user.id);
    if (!actor || actor.role !== 'admin' || actor.status !== 'active' || actor.deleted_at) {
      return denied(403, 'Administrator access has changed. Sign in again before managing accounts.');
    }
    return handler(req);
  })();
  res.status(result.status || 200).json(result.body);
};

router.get('/', async (req, res) => {
  const users = await db.prepare(`${SELECT_USER} WHERE u.deleted_at IS NULL ORDER BY u.created_at`).all();
  const access = await resolveTicketAccess(db, req.user);
  const categories = db.routingAvailable && access.can_manage_categories
    ? await db.prepare('SELECT * FROM system_categories ORDER BY name').all() : [];
  res.set('Cache-Control', 'private, no-store');
  res.json({ users: await Promise.all(users.map(async user => ({ ...user, protected_admin: await protectedAccount(user), focal_system_limit: user.email.toLowerCase() === PROJECT_HUB_FOCAL_EMAIL ? ['project-hub'] : null }))),
    focal_setup: !db.routingAvailable ? 'schema_required' : !access.can_manage_categories ? 'restricted' : 'ready',
    focal_categories: categories, can_manage_focals: db.routingAvailable && access.can_manage_categories });
});

// Edit the existing category mappings atomically through the account directory.
// Occupied slots and stale forms fail rather than replacing another focal silently.
router.patch('/:id/systems', objectBody, mutation(async req => {
  requireRouting(db);
  await assertAdmin(db, req.user.id);
  const target = await eligibleFocal(db, Number(req.params.id));
  const { assignments, expected } = req.body;
  const valid = rows => Array.isArray(rows) && rows.length <= 500 && rows.every(a =>
    a && typeof a.system_category_id === 'string' && ['primary', 'backup'].includes(a.kind))
    && new Set(rows.map(a => a.system_category_id)).size === rows.length;
  if (!valid(assignments) || !valid(expected)) throw error(400, 'Provide unique system assignments and the original assignments.');
  const categories = await db.prepare(`SELECT * FROM system_categories ORDER BY id${db.kind === 'postgres' ? ' FOR UPDATE' : ''}`).all();
  const current = categories.filter(c => c.primary_focal_id === target.id || c.backup_focal_id === target.id)
    .map(c => ({ system_category_id: c.id, kind: c.primary_focal_id === target.id ? 'primary' : 'backup' }));
  const canonical = rows => JSON.stringify(rows.map(a => [a.system_category_id, a.kind]).sort((a,b) => a[0].localeCompare(b[0])));
  if (canonical(current) !== canonical(expected)) throw error(409, 'Focal assignments changed. Refresh the directory before saving.');
  const desired = new Map(assignments.map(a => [a.system_category_id, a.kind]));
  if (assignments.some(a => !categories.some(c => c.id === a.system_category_id))) throw error(400, 'Unknown System Category.');
  const identity = await db.prepare('SELECT email FROM users WHERE id = ?').get(target.id);
  if (identity.email.toLowerCase() === PROJECT_HUB_FOCAL_EMAIL && assignments.some(a => a.system_category_id !== 'project-hub')) {
    throw error(400, 'The existing Isaac account is restricted to Project Hub.');
  }
  for (const category of categories) {
    const kind = desired.get(category.id);
    const beforeKind = category.primary_focal_id === target.id ? 'primary' : category.backup_focal_id === target.id ? 'backup' : undefined;
    if (kind === beforeKind) continue;
    if (kind && !category.active) throw error(400, 'Activate the System Category before adding a focal.');
    const after = { ...category, active: Boolean(category.active) };
    for (const slot of ['primary_focal_id', 'backup_focal_id']) if (after[slot] === target.id) after[slot] = null;
    if (kind) {
      const slot = kind === 'primary' ? 'primary_focal_id' : 'backup_focal_id';
      if (after[slot] != null) throw error(409, `${category.name} already has a ${kind} focal. Review System Categories to replace them.`);
      after[slot] = target.id;
    }
    await saveCategory(db, req.user.id, category.id, after);
  }
  return { body: { ok: true } };
}));

// Approve (status: 'active') or reject (status: 'rejected') an account.
// Also used to re-approve a rejected account or revoke an active one.
router.patch('/:id/status', objectBody, mutation(async (req) => {
  const { status } = req.body;
  if (!STATUSES.includes(status)) {
    return denied(400, `Status must be one of: ${STATUSES.join(', ')}.`);
  }

  const target = await db.prepare('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
  if (!target) return denied(404, 'User not found.');
  if (status !== 'active' && await protectedAccount(target)) return denied(409, PROTECTED_ADMIN_MESSAGE);
  if (target.id === req.user.id) {
    return denied(409, 'You cannot change the status of your own account.');
  }
  if (target.role === 'admin' && target.status === 'active' && status !== 'active' && await activeAdmins() <= 1) {
    return denied(409, 'Cannot deactivate the last remaining admin.');
  }

  await db.prepare("UPDATE users SET status = ?, reviewed_by = ?, reviewed_at = datetime('now') WHERE id = ?")
    .run(status, req.user.id, target.id);
  return { body: { user: await db.prepare(`${SELECT_USER} WHERE u.id = ?`).get(target.id) } };
}));

// Change a user's role. Admins use this to grant personnel/admin access.
router.patch('/:id/role', objectBody, mutation(async (req) => {
  const { role } = req.body;
  if (!ROLES.includes(role)) {
    return denied(400, `Role must be one of: ${ROLES.join(', ')}.`);
  }

  const target = await db.prepare('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
  if (!target) return denied(404, 'User not found.');
  if (role !== 'admin' && await protectedAccount(target)) return denied(409, PROTECTED_ADMIN_MESSAGE);

  // Guard against removing the last admin.
  if (target.role === 'admin' && role !== 'admin' && target.status === 'active') {
    if (await activeAdmins() <= 1) {
      return denied(409, 'Cannot demote the last remaining admin.');
    }
  }

  await db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, req.params.id);
  const updated = await db.prepare(`${SELECT_USER} WHERE u.id = ?`).get(req.params.id);
  return { body: { user: updated } };
}));

// Delete access while retaining the account's ticket and audit references.
router.delete('/:id', mutation(async (req) => {
  const target = await db.prepare('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
  if (!target) return denied(404, 'User not found.');
  if (await protectedAccount(target)) return denied(409, PROTECTED_ADMIN_MESSAGE);
  if (target.id === req.user.id) {
    return denied(409, 'You cannot delete your own account.');
  }
  if (target.role === 'admin' && target.status === 'active' && await activeAdmins() <= 1) {
    return denied(409, 'Cannot delete the last remaining admin.');
  }

  await db.prepare("UPDATE users SET deleted_at = datetime('now') WHERE id = ?").run(target.id);
  return { body: { ok: true } };
}));

export default router;
