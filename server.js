import express from 'express';
import session from 'express-session';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

import db from './src/runtimeDb.js';
import { asyncHandler } from './src/asyncRouter.js';
import SqliteSessionStore, { SESSION_COOKIE, sessionCookieOptions, clearSessionCookie } from './src/sessionStore.js';
import authRoutes from './src/routes/auth.js';
import ssoRoutes, { SSO_SESSION_MAX_AGE, ssoConfigured, ssoLoginUrl, appReturnTo, refreshPortalSession, expirePortalSession } from './src/routes/sso.js';
import ticketRoutes from './src/routes/tickets.js';
import userRoutes from './src/routes/users.js';
import dashboardRoutes from './src/routes/dashboard.js';
import navigationRoutes from './src/routes/navigation.js';
import { createCapaRouter } from './src/routes/capa.js';
import { createCapaRuntime } from './src/integrations/capa/runtime.js';
import { createCapaV2Runtime } from './src/capa-v2/runtime.js';
import { createNativeCapaRouter } from './src/capa/routes.js';
import { sameOriginMutations } from './src/requestSecurity.js';
import { appVersion } from './src/appVersion.js';
import { publishedRuntime } from './src/ssoDeployment.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 5000;
if ((process.env.NODE_ENV === 'production' || ['1', 'true'].includes(process.env.REPLIT_DEPLOYMENT))
    && (!process.env.SESSION_SECRET || process.env.SESSION_SECRET === 'dev-secret-change-me')) {
  await db.close();
  throw new Error('Production requires a persistent SESSION_SECRET.');
}

// Behind Replit's HTTPS proxy: trust X-Forwarded-Proto so secure cookies are issued.
app.set('trust proxy', 1);
app.disable('x-powered-by');
let portalFrameOrigin = '';
try {
  const issuer = new URL(process.env.SSO_ISSUER);
  if (issuer.protocol === 'https:') portalFrameOrigin = ` ${issuer.origin}`;
} catch { /* No silent Portal authorization when SSO is unconfigured. */ }
app.use((_req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'same-origin');
  res.set('Content-Security-Policy', `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'self'; frame-src 'self'${portalFrameOrigin}; frame-ancestors 'self'; form-action 'self'`);
  next();
});

// A readiness endpoint must never start SSO or depend on a browser session.
app.get('/livez', (_req, res) => res.set('Cache-Control', 'no-store').json({ status: 'alive' }));
app.get('/versionz', (_req, res) => res.set('Cache-Control', 'no-store').json(appVersion));
app.get('/healthz', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    await db.prepare('SELECT id FROM tickets LIMIT 1').get();
    res.status(200).json({ status: 'ok' });
  } catch { res.status(503).json({ status: 'unavailable' }); }
});

app.use('/api', (_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

// Preview setup is public configuration only. It grants no user or ticket access.
if (process.env.TICKETING_DEV_PREVIEW === '1' && !publishedRuntime()) {
  app.get('/api/development/config', (_req, res) => {
    const origin = process.env.TICKETING_DEV_ORIGIN;
    res.json({ origin, launchUrl: `${origin}/api/auth/lenog/login`,
      callback: `${origin}/api/auth/lenog/callback`, configured: ssoConfigured(),
      storage: 'isolated development SQLite', issues: JSON.parse(process.env.TICKETING_DEV_ISSUES || '[]') });
  });
  app.get(['/', '/index.html', '/submitted.html'], (req, res, next) => {
    if (ssoConfigured() || req.query.login === 'admin') return next();
    res.set('Cache-Control', 'no-store').sendFile(join(__dirname, 'public/development-setup.html'));
  });
}

app.use('/api', sameOriginMutations);
app.use(express.json({ limit: '128kb' }));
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
app.use(asyncHandler(refreshPortalSession));
app.use(asyncHandler(async (req, res, next) => {
  // Lenog sessions end one day after sign-in, however active the user has been.
  // Swapped for a fresh empty session so this request can still start a new login.
  if ((req.session.ssoLoginAt && Date.now() - req.session.ssoLoginAt > SSO_SESSION_MAX_AGE)
      || (req.session.portal && Date.now() >= req.session.portal.expiresAt)) {
    return expirePortalSession(req, res, next);
  }
  if (req.session.userId) {
    req.user = await db
      .prepare("SELECT id, name, email, role, department, portal_user_id, portal_synced_at FROM users WHERE id = ? AND status = 'active' AND deleted_at IS NULL")
      .get(req.session.userId);
    // Session points at a deleted or no-longer-active user — end it entirely.
    if (!req.user) {
      clearSessionCookie(req, res);
      return req.session.destroy(next);
    }
  }
  next();
}));

app.use((req, _res, next) => db.withActor(req.user?.id, next));

app.use('/api/auth/lenog', ssoRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/tickets', ticketRoutes);
app.use('/api/users', userRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/navigation', navigationRoutes);
// V2 uses the existing Management identity/database and independent tables.
// V1 remains isolated as reference; the V2 path never invokes its integration.
const v2 = process.env.TICKETING_DEV_CAPA_V2 === '1' || process.env.LENOG_CAPA_V2_ENABLED === '1';
const capaRuntime = v2 ? {} : await createCapaRuntime({ env: process.env, root: __dirname, database: db });
app.use('/api/capa', v2 ? await createCapaV2Runtime(db)
  : capaRuntime.native ? createNativeCapaRouter({ ...capaRuntime, db: capaRuntime.database }) : createCapaRouter({ ...capaRuntime, loginUrl: ssoLoginUrl }));

// Keep the publishing probe's GET / a fast 200 without contacting Lenog.
// Browsers still reuse the portal login; HTTP health checks do not execute JS.
// Error returns and the explicit staff recovery page bypass automatic SSO.
app.get(['/', '/index.html', '/submitted.html'], (req, res, next) => {
  if (req.user || !ssoConfigured() || req.query.sso_error || req.query.login === 'admin') return next();
  const returnTo = appReturnTo(req.originalUrl);
  const loginUrl = `/api/auth/lenog/login?silent=1&returnTo=${encodeURIComponent(returnTo)}`;
  res.status(200).type('html').set('Cache-Control', 'no-store').send(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>LENOG Management System</title></head>
<body>
  <p>Opening LENOG Portal sign-in.</p>
  <a id="portal-redirect" href="${loginUrl.replaceAll('&', '&amp;')}">Continue with LENOG Portal</a>
  <script src="/js/portal-redirect.js" defer></script>
</body>
</html>`);
});

app.use(express.static(join(__dirname, 'public'), {
  setHeaders(res, file) {
    // Entry pages and scripts change together. Do not retain obsolete runtime
    // code across preview reloads, even when an older script URL is requested.
    if (/\.(?:html|js)$/.test(file)) res.set('Cache-Control', 'no-store');
  },
}));

// JSON 404 for unmatched API routes.
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));

app.use((error, _req, res, next) => {
  console.error('Request failed:', error.code || error.name);
  if (res.headersSent) return next(error);
  if (error.code === 'TICKET_CONFLICT') return res.status(409).json({ error: error.message });
  if ([403, 404].includes(error.status)) return res.status(error.status).json({ error: error.message });
  if ([400, 413].includes(error.status)) return res.status(error.status).json({ error: error.status === 413 ? 'Request is too large.' : error.message });
  res.status(500).json({ error: 'The request could not be completed. Please try again.' });
});

try { await db.ready(); } catch (error) {
  console.error('Database startup failed:', error.code || error.name,
    db.storageMode === 'replit-managed'
      ? 'Check the managed production database and Publish schema synchronization. No migrations were attempted.'
      : 'Check the preserved-data launch configuration and schema. No migrations were attempted.');
  await capaRuntime.close?.();
  await db.close();
  process.exit(1);
}
const databaseDiagnostic = await db.connectionDiagnostic();
const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`Ticketing system running on http://localhost:${PORT}`);
  console.log(JSON.stringify(databaseDiagnostic));
  console.log(`Release ${appVersion.release} source ${appVersion.sourceSha256} database ${db.kind} storage ${db.storageMode}`);
  if (capaRuntime.native && capaRuntime.database !== db) console.log('LENOG CAPA: native PostgreSQL connected through a separate pool; existing Ticketing and authentication storage preserved.');
});

let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    const deadline = setTimeout(() => process.exit(1), 15000);
    deadline.unref();
    server.close(async () => {
      await capaRuntime.close?.();
      await db.close();
      clearTimeout(deadline);
      process.exit(0);
    });
    server.closeIdleConnections();
  });
}
