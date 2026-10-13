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
  res.json({ users: await Promise.all(users.map(async user => ({ ...user, protected_admin: await protectedAccount(user) }))) });
});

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
