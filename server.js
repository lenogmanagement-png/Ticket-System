import express from 'express';
import session from 'express-session';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

import db from './src/db.js';
import SqliteSessionStore, { SESSION_COOKIE, sessionCookieOptions, clearSessionCookie } from './src/sessionStore.js';
import authRoutes from './src/routes/auth.js';
import ssoRoutes, { SSO_SESSION_MAX_AGE, ssoConfigured, appReturnTo, refreshPortalSession } from './src/routes/sso.js';
import ticketRoutes from './src/routes/tickets.js';
import userRoutes from './src/routes/users.js';
import dashboardRoutes from './src/routes/dashboard.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 5000;

// Behind Replit's HTTPS proxy: trust X-Forwarded-Proto so secure cookies are issued.
app.set('trust proxy', 1);

// A readiness endpoint must never start SSO or depend on a browser session.
app.get('/healthz', (_req, res) => {
  db.prepare('SELECT id FROM tickets LIMIT 1').get();
  res.set('Cache-Control', 'no-store').status(200).json({ status: 'ok' });
});

app.use('/api', (_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

app.use(express.json());
app.use(
  session({
    name: SESSION_COOKIE,
    store: new SqliteSessionStore(),
    secret: process.env.SESSION_SECRET || 'dev-secret-change-me',
    resave: false,
    saveUninitialized: false,
    cookie: sessionCookieOptions,
  })
);

// Load the current user onto req.user for every request (if logged in).
app.use(refreshPortalSession);
app.use((req, res, next) => {
  // Lenog sessions end one day after sign-in, however active the user has been.
  // Swapped for a fresh empty session so this request can still start a new login.
  if ((req.session.ssoLoginAt && Date.now() - req.session.ssoLoginAt > SSO_SESSION_MAX_AGE)
      || (req.session.portal && Date.now() >= req.session.portal.expiresAt)) {
    return req.session.regenerate(() => next());
  }
  if (req.session.userId) {
    req.user = db
      .prepare("SELECT id, name, email, role, department, portal_user_id, portal_synced_at FROM users WHERE id = ? AND status = 'active' AND deleted_at IS NULL")
      .get(req.session.userId);
    // Session points at a deleted or no-longer-active user — end it entirely.
    if (!req.user) {
      clearSessionCookie(req, res);
      return req.session.destroy(() => next());
    }
  }
  next();
});

app.use('/api/auth/lenog', ssoRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/tickets', ticketRoutes);
app.use('/api/users', userRoutes);
app.use('/api/dashboard', dashboardRoutes);

// Keep the publishing probe's GET / a fast 200 without contacting Lenog.
// Browsers still reuse the portal login; HTTP health checks do not execute JS.
// Error returns and the explicit staff recovery page bypass automatic SSO.
app.get(['/', '/index.html', '/submitted.html'], (req, res, next) => {
  if (req.user || !ssoConfigured() || req.query.sso_error || req.query.login === 'admin') return next();
  const returnTo = appReturnTo(req.originalUrl);
  const loginUrl = `/api/auth/lenog/login?silent=1&returnTo=${encodeURIComponent(returnTo)}`;
  res.status(200).type('html').set('Cache-Control', 'no-store').send(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>LENOG Ticketing System</title></head>
<body>
  <p>Opening LENOG Portal sign-in.</p>
  <a href="${loginUrl.replaceAll('&', '&amp;')}">Continue with LENOG Portal</a>
  <script>window.location.replace(${JSON.stringify(loginUrl)});</script>
</body>
</html>`);
});

app.use(express.static(join(__dirname, 'public')));

// JSON 404 for unmatched API routes.
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Ticketing system running on http://localhost:${PORT}`);
});
