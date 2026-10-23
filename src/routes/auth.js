import { Router } from '../asyncRouter.js';
import bcrypt from 'bcryptjs';
import db from '../runtimeDb.js';
import { SESSION_COOKIE, sessionCookieOptions, clearSessionCookie } from '../sessionStore.js';
import { ssoLoginUrl, SSO_SESSION_MAX_AGE } from './sso.js';
import { createHmac } from 'node:crypto';
import { objectBody } from '../requestValidation.js';
import { publishedRuntime } from '../ssoDeployment.js';

const router = Router();
router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email, role: u.role,
  department: u.department, portal_user_id: u.portal_user_id, portal_synced_at: u.portal_synced_at });

const recovery = req => process.env.TICKETING_DEV_PREVIEW === '1' && !publishedRuntime()
  && !req.session.portal && !req.session.ssoLoginAt ? { recoveryLoginUrl: '/?login=admin' } : {};

// Identities are provisioned from LENOG; no separate registration or password.
router.post('/register', (req, res) => {
  return res.status(410).json({
    error: 'Use your LENOG Portal account. Ticketing registration is no longer required.',
    loginUrl: '/api/auth/lenog/login',
  });
});

// Existing password hashes and legacy sessions remain available for recovery.
router.post('/login', objectBody, async (req, res) => {
  if (typeof req.body.email !== 'string' || req.body.email.length > 254
      || typeof req.body.password !== 'string' || req.body.password.length > 256) {
    return res.status(400).json({ error: 'Provide a valid email and password.' });
  }
  const email = req.body.email.trim().toLowerCase();
  const password = req.body.password;
  const now = Date.now();
  const expires = now + 15 * 60000;
  const limits = [[`ip:${req.ip}`, 50], [`account:${req.ip}:${email}`, 10]];
  const permitted = await db.transaction(async () => {
    let allowed = true;
    for (const [value, limit] of limits) {
      const bucket = createHmac('sha256', process.env.SESSION_SECRET || 'dev-secret-change-me').update(value).digest('hex');
      const row = await db.prepare(`INSERT INTO login_attempts(bucket, attempts, expires) VALUES (?, 1, ?)
        ON CONFLICT(bucket) DO UPDATE SET
        attempts = CASE WHEN login_attempts.expires <= ? THEN 1 ELSE login_attempts.attempts + 1 END,
        expires = CASE WHEN login_attempts.expires <= ? THEN excluded.expires ELSE login_attempts.expires END
        RETURNING attempts, expires`).get(bucket, expires, now, now);
      if (row.attempts > limit) allowed = false;
    }
    return allowed;
  })();
  if (!permitted) return res.set('Retry-After', '900').status(429).json({ error: 'Too many sign-in attempts. Please try again in 15 minutes.' });

  const user = await db.prepare('SELECT * FROM users WHERE email = ? AND deleted_at IS NULL').get(email);
  if (!user || !await bcrypt.compare(password, user.password_hash)) {
    return res.status(401).json({ error: 'Invalid email or password.' });
  }
  if (user.status === 'pending') {
    return res.status(403).json({ error: 'Your account is waiting for admin approval. Please try again later.' });
  }
  if (user.status !== 'active') {
    return res.status(403).json({ error: 'Your account request was not approved. Please contact an admin.' });
  }
  if (!['admin', 'personnel'].includes(user.role)) {
    return res.status(403).json({ error: 'User accounts sign in through LENOG Portal.', loginUrl: ssoLoginUrl() });
  }

  // Recovery login is restricted to staff regardless of caller-supplied portal.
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
      res.json({ user: publicUser(user), ...recovery(req) });
    });
  });
});

// Remove the server-side session row and expire the browser cookie.
router.post('/logout', (req, res, next) => {
  req.session.destroy((error) => {
    clearSessionCookie(req, res);
    if (error) return next(error);
    res.json({ ok: true });
  });
});

// Who am I? Used by the frontend to restore session state on load.
// An expired, unknown or tampered cookie is cleared so the browser stops sending it.
router.get('/me', (req, res) => {
  if (!req.user) {
    // The original tab keeps checking /me while a separate sign-in window is
    // open. Do not erase its short-lived OIDC transaction/binding cookie.
    if (req.headers.cookie?.includes(`${SESSION_COOKIE}=`) && !req.session?.lenog && !req.session?.reauthBinding) clearSessionCookie(req, res);
    const binding = req.session?.reauthBinding;
    const absoluteExpiresAt = binding?.ssoLoginAt + SSO_SESSION_MAX_AGE;
    const recoverable = binding && Date.now() - binding.startedAt < 600000 && absoluteExpiresAt > Date.now();
    return res.status(401).json({ error: 'Not authenticated.', loginUrl: ssoLoginUrl(),
      ...(recoverable ? { renewal: { recoverable: true, userId: binding.userId, absoluteExpiresAt } } : {}),
    });
  }
  res.json({ user: publicUser(req.user), ...recovery(req),
    ...(req.session.portal ? { renewal: {
      expiresAt: req.session.portal.expiresAt,
      absoluteExpiresAt: req.session.ssoLoginAt + SSO_SESSION_MAX_AGE,
    } } : {}),
  });
});

// A visible CAPA editor calls this only after recent human interaction. It
// renews the existing cookie/store entry, never an expired Portal credential or
// the absolute SSO deadline. Normal Portal revalidation middleware still runs.
router.post('/activity', objectBody, (req,res) => {
  if(!req.user)return res.status(401).json({error:'Session expired — please sign in again.',loginUrl:ssoLoginUrl()});
  if(req.body.scope!=='capa'||req.body.userId!==req.user.id)return res.status(403).json({error:'Activity must belong to the authenticated account.'});
  const now=Date.now(),remaining=req.session.ssoLoginAt?req.session.ssoLoginAt+SSO_SESSION_MAX_AGE-now:sessionCookieOptions.maxAge;
  if(remaining<=0)return res.status(401).json({error:'Session expired — please sign in again.',loginUrl:ssoLoginUrl()});
  // Avoid repeatedly resetting cookies when several active tabs send a heartbeat.
  const changed=!req.session.activeWorkAt||now-req.session.activeWorkAt>=15000;
  if(changed){
    req.session.activeWorkAt=now;req.session.cookie.maxAge=Math.min(sessionCookieOptions.maxAge,remaining);
  }
  const respond=error=>{
    if(error)return res.status(503).json({error:'Could not renew the session. Your work remains on this page.'});
    res.json({user:publicUser(req.user),expiresAt:new Date(req.session.cookie.expires).getTime(),
      ...(req.session.portal?{renewal:{expiresAt:req.session.portal.expiresAt,absoluteExpiresAt:req.session.ssoLoginAt+SSO_SESSION_MAX_AGE}}:{})});
  };
  if(changed)req.session.save(respond);else respond();
});

export default router;
