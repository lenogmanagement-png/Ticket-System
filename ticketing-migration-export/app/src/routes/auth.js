import { Router } from 'express';
import bcrypt from 'bcryptjs';
import db from '../db.js';
import { SESSION_COOKIE, clearSessionCookie } from '../sessionStore.js';

const router = Router();

const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email, role: u.role });

// Register. Anyone self-registering becomes a plain "user" whose account is
// 'pending' until an admin approves it under Manage users; no session is started.
// Elevated roles (personnel/admin) are assigned by an admin via /api/users.
router.post('/register', (req, res) => {
  const name = (req.body.name || '').trim();
  const email = (req.body.email || '').trim().toLowerCase();
  const password = req.body.password || '';

  if (!name || !email || !password) {
    return res.status(400).json({ error: 'Name, email, and password are required.' });
  }
  if (password.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters.' });
  }

  const exists = db.prepare('SELECT status FROM users WHERE email = ?').get(email);
  if (exists) {
    const error =
      exists.status === 'pending'
        ? 'An account with that email is already waiting for admin approval.'
        : 'An account with that email already exists.';
    return res.status(409).json({ error });
  }

  const hash = bcrypt.hashSync(password, 10);
  db.prepare(
    "INSERT INTO users (name, email, password_hash, role, status) VALUES (?, ?, ?, 'user', 'pending')"
  ).run(name, email, hash);

  res.status(201).json({
    pending: true,
    message: 'Account created. An admin needs to approve it before you can log in.',
  });
});

router.post('/login', (req, res) => {
  const email = (req.body.email || '').trim().toLowerCase();
  const password = req.body.password || '';

  const user = db.prepare('SELECT * FROM users WHERE email = ? AND deleted_at IS NULL').get(email);
  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    return res.status(401).json({ error: 'Invalid email or password.' });
  }
  if (user.status === 'pending') {
    return res.status(403).json({ error: 'Your account is waiting for admin approval. Please try again later.' });
  }
  if (user.status !== 'active') {
    return res.status(403).json({ error: 'Your account request was not approved. Please contact an admin.' });
  }

  // The login page has separate User and Admin entrances. Users only use User login,
  // admins only Admin login; management (read-only staff) may use either.
  if (req.body.portal === 'admin' && user.role === 'user') {
    return res.status(403).json({ error: 'This account does not have admin access. Please use User login.' });
  }
  if (req.body.portal === 'user' && user.role === 'admin') {
    return res.status(403).json({ error: 'Admin accounts sign in with Admin login.' });
  }

  // Fresh session id on login (prevents session fixation). Only the user id is
  // stored server-side; no credentials ever go into the session or cookie.
  req.session.regenerate((err) => {
    if (err) return res.status(500).json({ error: 'Could not start session.' });
    req.session.userId = user.id;
    req.session.save((err) => {
      if (err) return res.status(500).json({ error: 'Could not start session.' });
      res.json({ user: publicUser(user) });
    });
  });
});

// Remove the server-side session row and expire the browser cookie.
router.post('/logout', (req, res) => {
  req.session.destroy(() => {
    clearSessionCookie(req, res);
    res.json({ ok: true });
  });
});

// Who am I? Used by the frontend to restore session state on load.
// An expired, unknown or tampered cookie is cleared so the browser stops sending it.
router.get('/me', (req, res) => {
  if (!req.user) {
    if (req.headers.cookie?.includes(`${SESSION_COOKIE}=`)) clearSessionCookie(req, res);
    return res.status(401).json({ error: 'Not authenticated.' });
  }
  res.json({ user: publicUser(req.user) });
});

export default router;
