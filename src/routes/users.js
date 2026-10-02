import { Router } from 'express';
import db from '../db.js';
import { requireRole } from '../middleware.js';

const router = Router();
router.use(requireRole('admin'));

const ROLES = ['user', 'personnel', 'admin'];

router.get('/', (req, res) => {
  const users = db
    .prepare('SELECT id, name, email, role, created_at FROM users ORDER BY created_at')
    .all();
  res.json({ users });
});

// Change a user's role. Admins use this to grant personnel/admin access.
router.patch('/:id/role', (req, res) => {
  const { role } = req.body;
  if (!ROLES.includes(role)) {
    return res.status(400).json({ error: `Role must be one of: ${ROLES.join(', ')}.` });
  }

  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!target) return res.status(404).json({ error: 'User not found.' });

  // Guard against removing the last admin.
  if (target.role === 'admin' && role !== 'admin') {
    const admins = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get().n;
    if (admins <= 1) {
      return res.status(409).json({ error: 'Cannot demote the last remaining admin.' });
    }
  }

  db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, req.params.id);
  const updated = db
    .prepare('SELECT id, name, email, role, created_at FROM users WHERE id = ?')
    .get(req.params.id);
  res.json({ user: updated });
});

export default router;
