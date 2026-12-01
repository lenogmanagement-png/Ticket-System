import express from 'express';
import { existsSync, readFileSync } from 'node:fs';
import session from 'express-session';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

import db from './src/runtimeDb.js';
import { asyncHandler } from './src/asyncRouter.js';
import SqliteSessionStore, { SESSION_COOKIE, sessionCookieOptions, clearSessionCookie } from './src/sessionStore.js';
import authRoutes from './src/routes/auth.js';
import ssoRoutes, { ssoConfigured, ssoLoginUrl, appReturnTo, refreshPortalSession } from './src/routes/sso.js';
import systemCategoryRoutes from './src/routes/systemCategories.js';
import notificationRoutes from './src/routes/ticketNotifications.js';
import ticketRoutes from './src/routes/tickets.js';
import userRoutes from './src/routes/users.js';
import dashboardRoutes from './src/routes/dashboard.js';
import navigationRoutes from './src/routes/navigation.js';
import { createIntakeRouter } from './src/routes/intake.js';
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
let databaseReady = false;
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
  if (!databaseReady) return res.status(503).json({ status: 'starting' });
  try {
    await db.prepare('SELECT id FROM tickets LIMIT 1').get();
    res.status(200).json(db.routingAvailable ? { status: 'ok' } : { status: 'ok', system_category_routing: 'setup_required' });
  } catch { res.status(503).json({ status: 'unavailable' }); }
});

// The public entry document contains no account/ticket data. Serve it before
// sessions and Portal refresh so a publishing probe (including a stale cookie)
// never waits for a database connection or an external identity provider.
const entryPath = join(__dirname, 'public/index.html');
const entryDocument = existsSync(entryPath) ? readFileSync(entryPath, 'utf8') : null;
const setupDocument = process.env.TICKETING_DEV_PREVIEW === '1' && !publishedRuntime()
  ? readFileSync(join(__dirname, 'public/development-setup.html'), 'utf8') : null;
app.get(['/', '/index.html'], (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (setupDocument && !ssoConfigured() && req.query.login !== 'admin') return res.status(200).type('html').send(setupDocument);
  const hasSessionCookie = (req.headers.cookie || '').split(';').some(value => value.trim().startsWith(`${SESSION_COOKIE}=`));
  if (!hasSessionCookie && ssoConfigured() && !req.query.sso_error && req.query.login !== 'admin') {
    const loginUrl = `/api/auth/lenog/login?silent=1&returnTo=${encodeURIComponent(appReturnTo(req.originalUrl))}`;
    return res.status(200).type('html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>LENOG Management System</title></head>
<body><p>Opening LENOG Portal sign-in.</p><a id="portal-redirect" href="${loginUrl.replaceAll('&', '&amp;')}">Continue with LENOG Portal</a><script src="/js/portal-redirect.js" defer></script></body></html>`);
  }
  // Cookie presence only chooses a public document; /api/auth/me still verifies
  // the real identity and every API independently enforces authorization.
  if (!entryDocument) return res.status(503).type('text').send('The application entry document is unavailable.');
  res.status(200).type('html').send(entryDocument);
});

app.use('/api', (_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  if (!databaseReady) return res.status(503).set('Retry-After', '1').json({ code: 'APPLICATION_STARTING', error: 'The application is starting. Please retry shortly.' });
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
  app.get('/submitted.html', (req, res, next) => {
    if (ssoConfigured() || req.query.login === 'admin') return next();
    res.set('Cache-Control', 'no-store').sendFile(join(__dirname, 'public/development-setup.html'));
  });
}

// Key-authenticated intake for the automated triage client (reads, plus one
// separately keyed report write). Mounted
// before sessions and Portal refresh so it never issues cookies or starts SSO.
app.use('/api/intake', createIntakeRouter());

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
  if (req.session?.userId) {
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
app.use('/api/system-categories', systemCategoryRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/tickets', ticketRoutes);
app.use('/api/users', userRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/navigation', navigationRoutes);
// V2 uses the existing Management identity/database and independent tables.
// V1 remains isolated as reference; the V2 path never invokes its integration.
const v2 = process.env.TICKETING_DEV_CAPA_V2 === '1' || process.env.LENOG_CAPA_V2_ENABLED === '1';
let capaRuntime = {}, capaHandler;
app.use('/api/capa', (req, res, next) => capaHandler ? capaHandler(req, res, next)
  : res.status(503).set('Retry-After', '1').json({ code: 'CAPA_INITIALIZING', error: 'CAPA is starting. Please retry shortly.' }));

// Keep the publishing probe's GET / a fast 200 without contacting Lenog.
// Browsers still reuse the portal login; HTTP health checks do not execute JS.
// Error returns and the explicit staff recovery page bypass automatic SSO.
app.get('/submitted.html', (req, res, next) => {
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
  if ([403, 404, 409].includes(error.status)) return res.status(error.status).json({ error: error.message });
  if (['SYSTEM_CATEGORY_SCHEMA_REQUIRED', 'TICKET_SCOPE_UNAVAILABLE'].includes(error.code)) return res.status(503).json({ code: error.code, error: error.message });
  if ([400, 413].includes(error.status)) return res.status(error.status).json({ error: error.status === 413 ? 'Request is too large.' : error.message });
  res.status(500).json({ error: 'The request could not be completed. Please try again.' });
});

// Bind immediately. Root/liveness stay fast while dependencies initialize;
// readiness and protected APIs remain unavailable until core validation passes.
const server = app.listen(PORT, '0.0.0.0', async () => {
  try {
    await db.ready();
    if (stopping) return;
    databaseReady = true;
    if (!db.routingAvailable) console.error(JSON.stringify({ event: 'SYSTEM_CATEGORY_SCHEMA_REQUIRED', missing: db.routingMissing,
      action: 'Apply the approved system category migration; existing ticket workflows remain available.' }));
  } catch (error) {
    if (stopping) return;
    console.error('Database startup failed:', error.code || error.name,
      error.schemaTable ? `Required schema missing in ${error.schemaTable}. Apply the approved migration.`
        : 'Check database configuration, schema and safeguards. No migrations were attempted.');
    await db.close();
    process.exit(1);
  }
  // Optional modules and diagnostics cannot hold up the publishing probe.
  try {
    capaRuntime = v2 ? {} : await createCapaRuntime({ env: process.env, root: __dirname, database: db });
    if (stopping) { await capaRuntime.close?.(); return; }
    capaHandler = v2 ? await createCapaV2Runtime(db)
      : capaRuntime.native ? createNativeCapaRouter({ ...capaRuntime, db: capaRuntime.database })
        : createCapaRouter({ ...capaRuntime, loginUrl: ssoLoginUrl });
  } catch (error) {
    console.error(JSON.stringify({ event: 'CAPA_UNAVAILABLE', code: error.code || error.name }));
  }
  console.log(`Ticketing system running on http://localhost:${PORT}`);
  console.log(`Release ${appVersion.release} source ${appVersion.sourceSha256} database ${db.kind} storage ${db.storageMode}`);
  if (capaRuntime.native && capaRuntime.database !== db) console.log('LENOG CAPA: native PostgreSQL connected through a separate pool; existing Ticketing and authentication storage preserved.');
  console.log(JSON.stringify(await db.connectionDiagnostic()));
});

let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    databaseReady = false;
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
