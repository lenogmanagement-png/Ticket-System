import { Router } from 'express';
import db from '../db.js';
import { requireRole } from '../middleware.js';

const router = Router();
router.use(requireRole('admin'));

const ROLES = ['user', 'personnel', 'admin'];
const STATUSES = ['active', 'rejected'];

const SELECT_USER = `
  SELECT u.id, u.name, u.email, u.role, u.status, u.created_at, u.reviewed_at,
         u.department, u.portal_user_id, u.portal_synced_at,
         r.name AS reviewed_by_name
  FROM users u
  LEFT JOIN users r ON r.id = u.reviewed_by
`;

const activeAdmins = () =>
  db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND status = 'active' AND deleted_at IS NULL").get().n;

router.get('/', (req, res) => {
  const users = db.prepare(`${SELECT_USER} WHERE u.deleted_at IS NULL ORDER BY u.created_at`).all();
  res.json({ users });
});

// Approve (status: 'active') or reject (status: 'rejected') an account.
// Also used to re-approve a rejected account or revoke an active one.
router.patch('/:id/status', (req, res) => {
  const { status } = req.body;
  if (!STATUSES.includes(status)) {
    return res.status(400).json({ error: `Status must be one of: ${STATUSES.join(', ')}.` });
  }

  const target = db.prepare('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
  if (!target) return res.status(404).json({ error: 'User not found.' });
  if (target.id === req.user.id) {
    return res.status(409).json({ error: 'You cannot change the status of your own account.' });
  }
  if (target.role === 'admin' && target.status === 'active' && status !== 'active' && activeAdmins() <= 1) {
    return res.status(409).json({ error: 'Cannot deactivate the last remaining admin.' });
  }

  db.prepare("UPDATE users SET status = ?, reviewed_by = ?, reviewed_at = datetime('now') WHERE id = ?")
    .run(status, req.user.id, target.id);
  res.json({ user: db.prepare(`${SELECT_USER} WHERE u.id = ?`).get(target.id) });
});

// Change a user's role. Admins use this to grant personnel/admin access.
router.patch('/:id/role', (req, res) => {
  const { role } = req.body;
  if (!ROLES.includes(role)) {
    return res.status(400).json({ error: `Role must be one of: ${ROLES.join(', ')}.` });
  }

  const target = db.prepare('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
  if (!target) return res.status(404).json({ error: 'User not found.' });

  // Guard against removing the last admin.
  if (target.role === 'admin' && role !== 'admin' && target.status === 'active') {
    if (activeAdmins() <= 1) {
      return res.status(409).json({ error: 'Cannot demote the last remaining admin.' });
    }
  }

  db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, req.params.id);
  const updated = db.prepare(`${SELECT_USER} WHERE u.id = ?`).get(req.params.id);
  res.json({ user: updated });
});

// Delete access while retaining the account's ticket and audit references.
router.delete('/:id', (req, res) => {
  const target = db.prepare('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL').get(req.params.id);
  if (!target) return res.status(404).json({ error: 'User not found.' });
  if (target.id === req.user.id) {
    return res.status(409).json({ error: 'You cannot delete your own account.' });
  }
  if (target.role === 'admin' && target.status === 'active' && activeAdmins() <= 1) {
    return res.status(409).json({ error: 'Cannot delete the last remaining admin.' });
  }

  db.prepare("UPDATE users SET deleted_at = datetime('now') WHERE id = ?").run(target.id);
  res.json({ ok: true });
});

export default router;
