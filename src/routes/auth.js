import { Router } from 'express';
import bcrypt from 'bcryptjs';
import db from '../db.js';
import { SESSION_COOKIE, clearSessionCookie } from '../sessionStore.js';
import { ssoLoginUrl } from './sso.js';

const router = Router();
router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email, role: u.role,
  department: u.department, portal_user_id: u.portal_user_id, portal_synced_at: u.portal_synced_at });

// Identities are provisioned from LENOG; no separate registration or password.
router.post('/register', (req, res) => {
  return res.status(410).json({
    error: 'Use your LENOG Portal account. Ticketing registration is no longer required.',
    loginUrl: '/api/auth/lenog/login',
  });
});

// Existing password hashes and legacy sessions remain available for recovery.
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
    return res.status(401).json({ error: 'Not authenticated.', loginUrl: ssoLoginUrl() });
  }
  res.json({ user: publicUser(req.user) });
});

export default router;
