// Lenog single sign-on (OpenID Connect, authorization code + PKCE).
// Lenog is the primary identity provider; existing staff login is a recovery path.
//
//   GET /api/auth/lenog/login     — opened by the Lenog home-page tile
//   GET /api/auth/lenog/callback  — Lenog redirects back here (SSO_REDIRECT_URI)
//
// Env: SSO_ISSUER, SSO_CLIENT_ID, SSO_CLIENT_SECRET, and optionally SSO_REDIRECT_URI
// (defaults to the confirmed published callback in production, or this host in development).
import { Router } from '../asyncRouter.js';
import * as client from 'openid-client';
import db from '../runtimeDb.js';
import { sealPortalToken, openPortalToken } from '../portalToken.js';
import { clearSessionCookie } from '../sessionStore.js';
import { ssoRedirectUri, publishedRuntime, deploymentUrl } from '../ssoDeployment.js';
import { isProtectedPortalIdentity } from '../protectedAdmin.js';
import { centralUrls } from '../losNavigation.js';

const router = Router();
router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

// Return to the portal without ending the ticketing session.
router.get('/home', (req, res) => {
  try {
    const home = process.env.LENOG_HOME_URL
      ? new URL(process.env.LENOG_HOME_URL)
      : new URL('/app', process.env.SSO_ISSUER);
    if (!['https:', 'http:'].includes(home.protocol)) throw new Error('Invalid portal URL');
    res.redirect(home.href);
  } catch {
    res.status(503).type('text').send('The Lenog portal home URL has not been configured.');
  }
});

// Sessions started via Lenog last at most one day, measured from sign-in.
export const SSO_SESSION_MAX_AGE = 1000 * 60 * 60 * 24;
export const PORTAL_SYNC_INTERVAL = 1000 * 60 * 5;
const LOGIN_MAX_AGE = 1000 * 60 * 10;
const departmentClaim = () => process.env.SSO_DEPARTMENT_CLAIM || 'department';
const userIdClaim = () => process.env.SSO_USER_ID_CLAIM || 'user_id';
const profileText = (value) => typeof value === 'string' ? value.trim() : '';
const portalUserId = (claims) => {
  const id = claims[userIdClaim()];
  return (typeof id === 'string' && id.trim()) || (typeof id === 'number' && Number.isFinite(id) ? String(id) : claims.sub);
};
function mergeProfile(claims, profile) {
  const merged = { ...claims };
  for (const field of ['email', 'email_verified', 'name', 'given_name', 'family_name', departmentClaim(), userIdClaim()]) {
    if (Object.hasOwn(profile, field)) merged[field] = profile[field];
  }
  return merged;
}

const env = () => ({
  issuer: process.env.SSO_ISSUER,
  clientId: process.env.SSO_CLIENT_ID,
  clientSecret: process.env.SSO_CLIENT_SECRET,
});
export const ssoConfigured = () => Object.values(env()).every(Boolean);
export const ssoLoginUrl = () => ssoConfigured() ? '/api/auth/lenog/login?silent=1' : undefined;

// Only return to app pages, never an external site or another auth endpoint.
export function appReturnTo(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return '/';
  let url;
  try { url = new URL(value, 'http://ticketing.local'); } catch { return '/'; }
  if (url.origin !== 'http://ticketing.local' || !['/', '/index.html', '/submitted.html', '/auth-resumed.html'].includes(url.pathname)) return '/';
  url.searchParams.delete('sso_error');
  url.searchParams.delete('login');
  return url.pathname + url.search;
}

// Discovery is fetched once and cached; a failed attempt is retried on the next login.
let configPromise = null;
function getConfig() {
  if (!configPromise) {
    const { issuer, clientId, clientSecret } = env();
    configPromise = client.discovery(new URL(issuer), clientId, clientSecret, undefined, { timeout: 10 }).then((config) => {
      if (publishedRuntime()) {
        for (const field of ['authorization_endpoint', 'token_endpoint', 'userinfo_endpoint', 'jwks_uri']) {
          const endpoint = config.serverMetadata()[field];
          if (endpoint) deploymentUrl(endpoint);
        }
      }
      return config;
    }).catch((err) => {
      configPromise = null;
      throw err;
    });
  }
  return configPromise;
}

// Catalog calls use the existing OIDC client and its verified subject check.
export async function navigationProfile(portal, userId) {
  const config = await getConfig();
  if (config.serverMetadata().issuer !== portal.issuer) throw new Error('Issuer mismatch');
  const endpoint = new URL(config.serverMetadata().userinfo_endpoint);
  const source = new URL(portal.issuer);
  if (endpoint.origin !== source.origin || endpoint.protocol !== 'https:' || endpoint.username || endpoint.password) throw new Error('Unsafe UserInfo endpoint');
  const identity = await db.prepare('SELECT user_id FROM sso_identities WHERE issuer = ? AND sub = ?').get(portal.issuer, portal.sub);
  if (!identity || identity.user_id !== userId) throw new Error('Missing local identity binding');
  // A per-request configuration bounds catalog responses without altering the
  // cached login client or concurrent authentication requests.
  const catalogConfig = new client.Configuration(config.serverMetadata(), config.clientMetadata().client_id, config.clientMetadata());
  catalogConfig[client.customFetch] = async (url, options) => {
    if (String(url) !== endpoint.href) throw new Error('Unexpected UserInfo URL');
    const response = await fetch(url, { ...options, redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(5000) });
    const reader = response.body?.getReader();
    if (!reader) throw new Error('Missing UserInfo response');
    const chunks = []; let bytes = 0;
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > 1024 * 1024) { await reader.cancel(); throw new Error('Oversized UserInfo response'); }
      chunks.push(part.value);
    }
    return new Response(Buffer.concat(chunks), { status: response.status, headers: response.headers });
  };
  return client.fetchUserInfo(catalogConfig, openPortalToken(portal.token), portal.sub);
}
const navigationConfigured = () => { try { centralUrls(); return true; } catch { return false; } };

// Back to the login page with a short error code the frontend turns into a message.
const fail = (res, code, returnTo = '/') => {
  const url = new URL(appReturnTo(returnTo), 'http://ticketing.local');
  url.searchParams.set('sso_error', code);
  return res.redirect(url.pathname + url.search);
};

router.get('/login', async (req, res) => {
  const background = req.query.background === '1';
  const returnTo = background ? '/auth-resumed.html' : appReturnTo(req.query.returnTo);
  if (!ssoConfigured()) return fail(res, 'not_configured', returnTo);
  let redirectUri;
  try {
    redirectUri = ssoRedirectUri(req);
    if (publishedRuntime()) deploymentUrl(process.env.SSO_ISSUER);
  } catch (error) {
    console.error('Lenog deployment configuration:', error.message);
    return fail(res, 'deployment_configuration', returnTo);
  }
  // The pending OIDC state cookie and callback must live on the same origin.
  // Honor an explicitly configured callback even when runtime flags are absent.
  // Otherwise a preview/alias can save state on one host and return to another.
  const canonical = new URL(redirectUri);
  if ((publishedRuntime() || process.env.SSO_REDIRECT_URI) && `${req.protocol}://${req.get('host')}` !== canonical.origin) {
    const url = new URL('/api/auth/lenog/login', canonical);
    url.searchParams.set('silent', req.query.silent === '0' ? '0' : '1');
    if (background) url.searchParams.set('background', '1');
    url.searchParams.set('returnTo', returnTo);
    return res.redirect(url.href);
  }
  // Preserve staff recovery login. Configured LOS destination launches must
  // start fresh OIDC even when this same LOS user already has a module session.
  const recovery = req.session.reauthBinding;
  const recoveryValid = recovery && Date.now() - recovery.startedAt < LOGIN_MAX_AGE
    && Date.now() - recovery.ssoLoginAt < SSO_SESSION_MAX_AGE;
  const renew = (req.user && req.session.portal && (background || navigationConfigured())) || recoveryValid;
  // Background authorization can only renew an existing identity. It cannot
  // create a fresh login or extend the absolute authentication deadline.
  if (background && !renew) return fail(res, 'expired', returnTo);
  if (req.user && !renew) return res.redirect(returnTo);
  let config;
  try {
    config = await getConfig();
  } catch (err) {
    console.error('Lenog discovery failed:', err.code || err.name);
    return fail(res, 'unavailable', returnTo);
  }

  const codeVerifier = client.randomPKCECodeVerifier();
  const state = client.randomState();
  const nonce = client.randomNonce();
  const silent = background || req.query.silent !== '0';
  const catalogScope = navigationConfigured() && config.serverMetadata().scopes_supported?.includes('los:systems');
  const url = client.buildAuthorizationUrl(config, {
    redirect_uri: redirectUri,
    scope: catalogScope ? 'openid email profile los:systems' : 'openid email profile',
    response_type: 'code',
    code_challenge: await client.calculatePKCECodeChallenge(codeVerifier),
    code_challenge_method: 'S256',
    state,
    nonce,
    ...(silent ? { prompt: 'none' } : {}),
  });

  req.session.lenog = { codeVerifier, state, nonce, redirectUri, returnTo, silent, background, catalogScope: Boolean(catalogScope), startedAt: Date.now(),
    ...(renew ? { binding: recoveryValid ? recovery : { userId: req.session.userId, issuer: req.session.portal.issuer,
      sub: req.session.portal.sub, ssoLoginAt: req.session.ssoLoginAt } } : {}) };
  if (!renew) req.session.cookie.maxAge = LOGIN_MAX_AGE;
  req.session.save((err) => {
    if (err) return fail(res, 'session', returnTo);
    res.redirect(url.href);
  });
});

// Find or create the local account for a verified Lenog identity. Returns
// { user } or { error } for accounts this app has rejected or deleted.
// Normal Portal roles never elevate access. The explicitly designated permanent
// Admin recovers access through his verified issuer/subject, even in a new database.
export const linkAccount = db.transaction(async (issuer, claims) => {
  const permanentAdmin = isProtectedPortalIdentity(issuer, claims.sub);
  const email = profileText(claims.email).toLowerCase();
  if (db.kind === 'postgres') {
    await db.prepare('SELECT pg_advisory_xact_lock(hashtext(?))')
      .get(`sso:${email || `${issuer}:${claims.sub}`}`);
  }
  const profileName = profileText(claims.name) || [profileText(claims.given_name), profileText(claims.family_name)].filter(Boolean).join(' ');
  const name = profileName || email;

  const linked = await db
    .prepare('SELECT u.* FROM sso_identities i JOIN users u ON u.id = i.user_id WHERE i.issuer = ? AND i.sub = ?')
    .get(issuer, claims.sub);
  const emailMatches = !linked && email
    ? await db.prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE LIMIT 2').all(email)
    : [];
  // Older databases enforce case-sensitive uniqueness. Never choose arbitrarily
  // between two legacy accounts that differ only by email capitalization.
  if (emailMatches.length > 1) return { error: 'identity_mismatch' };
  const existingEmail = emailMatches[0];
  // A signed but unverified email must not take over an existing local identity.
  if (existingEmail && claims.email_verified !== true) return { error: 'unverified_email' };
  let user = linked || existingEmail;

  if (!user) {
    if (!email) return { error: 'no_email' };
    // Retain the existing NOT NULL schema without generating a local password.
    const unusableHash = '!lenog-sso';
    const { lastInsertRowid } = await db
      .prepare("INSERT INTO users (name, email, password_hash, role, status) VALUES (?, ?, ?, 'user', 'active')")
      .run(name, email, unusableHash);
    user = await db.prepare('SELECT * FROM users WHERE id = ?').get(lastInsertRowid);
  }

  if (user.deleted_at && !permanentAdmin) return { error: 'deleted' };
  if (user.status === 'rejected' && !permanentAdmin) return { error: 'rejected' };
  // An account already tied to a different Lenog identity is not re-linked by email.
  if (!linked && await db.prepare('SELECT 1 FROM sso_identities WHERE issuer = ? AND user_id = ?').get(issuer, user.id)) {
    return { error: 'identity_mismatch' };
  }

  // Reject conflicting identities before changing any existing account fields.
  const updateEmail = linked && email && email !== user.email.toLowerCase() && claims.email_verified === true;
  if (updateEmail && await db.prepare('SELECT id FROM users WHERE email = ? COLLATE NOCASE AND id != ?').get(email, user.id)) {
    return { error: 'identity_mismatch' };
  }
  if (permanentAdmin) {
    await db.prepare("UPDATE users SET role = 'admin', status = 'active', deleted_at = NULL WHERE id = ?").run(user.id);
  } else if (user.status === 'pending') {
    await db.prepare("UPDATE users SET status = 'active', reviewed_by = NULL, reviewed_at = datetime('now') WHERE id = ?")
      .run(user.id);
  }
  if (!linked) {
    await db.prepare('INSERT INTO sso_identities (issuer, sub, user_id) VALUES (?, ?, ?)').run(issuer, claims.sub, user.id);
  }
  // Refresh Portal profile data without changing local roles or ticket ids.
  if (updateEmail) {
    await db.prepare('UPDATE users SET email = ? WHERE id = ?').run(email, user.id);
  }
  await db.prepare(`UPDATE users SET name = ?, department = COALESCE(?, department),
    portal_user_id = ?, portal_synced_at = datetime('now') WHERE id = ?`)
    .run(profileName || user.name, profileText(claims[departmentClaim()]) || null,
      Object.hasOwn(claims, userIdClaim()) ? portalUserId(claims) : user.portal_user_id || claims.sub, user.id);
  return { user: await db.prepare('SELECT * FROM users WHERE id = ?').get(user.id) };
});

// An expired token grants no API access. Retain only an identity binding for a
// short reauthorization transaction; never retain the expired bearer token.
export function expirePortalSession(req, res, next) {
  const portal = req.session.portal;
  const binding = portal && req.session.userId ? { userId: req.session.userId,
    issuer: portal.issuer, sub: portal.sub, ssoLoginAt: req.session.ssoLoginAt, startedAt: Date.now() } : null;
  clearSessionCookie(req, res);
  req.session.regenerate(error => {
    if (error) return next(error);
    if (binding && Date.now() - binding.ssoLoginAt < SSO_SESSION_MAX_AGE) {
      req.session.reauthBinding = binding;
      req.session.cookie.maxAge = LOGIN_MAX_AGE;
    }
    next();
  });
}

// Revalidate active API sessions against the Portal every five minutes.
export async function refreshPortalSession(req, res, next) {
  const portal = req.session.portal;
  if (!portal || !req.path.startsWith('/api/') || req.path.startsWith('/api/auth/lenog/')
      || req.path.startsWith('/api/navigation/') || req.path === '/api/auth/logout') return next();
  const endSession = () => expirePortalSession(req, res, next);
  if (Date.now() >= portal.expiresAt || Date.now() - req.session.ssoLoginAt > SSO_SESSION_MAX_AGE) return endSession();
  if (Date.now() - portal.checkedAt < PORTAL_SYNC_INTERVAL) return next();
  let token;
  try { token = openPortalToken(portal.token); } catch { return endSession(); }
  try {
    const config = await getConfig();
    if (config.serverMetadata().issuer !== portal.issuer) return endSession();
    if (!config.serverMetadata().userinfo_endpoint) return next();
    const profile = await client.fetchUserInfo(config, token, portal.sub);
    const identity = await db.prepare('SELECT user_id FROM sso_identities WHERE issuer = ? AND sub = ?').get(portal.issuer, portal.sub);
    if (identity?.user_id !== req.session.userId) return endSession();
    const result = await linkAccount(portal.issuer, profile);
    if (result.error) return endSession();
    portal.checkedAt = Date.now();
    req.session.save((error) => error ? res.status(503).json({ error: 'Could not synchronize Portal access. Please try again.' }) : next());
  } catch (error) {
    const status = error.cause?.status || error.cause?.cause?.status;
    if ([401, 403].includes(status) || error.code === 'OAUTH_WWW_AUTHENTICATE_CHALLENGE' || error.code === 'OAUTH_JSON_ATTRIBUTE_COMPARISON_FAILED') return endSession();
    // A transient outage denies this request without deleting accounts or sessions.
    res.status(503).json({ error: 'LENOG Portal is temporarily unavailable. Please try again.' });
  }
}

router.get('/callback', async (req, res) => {
  const pending = req.session.lenog;
  delete req.session.lenog;
  if (!ssoConfigured()) return fail(res, 'not_configured');
  if (!pending) return fail(res, 'expired');
  if (pending.startedAt && Date.now() - pending.startedAt > LOGIN_MAX_AGE) return fail(res, 'expired', pending.returnTo);

  let claims;
  let tokens;
  let tokenIssuedAt;
  let config;
  try {
    config = await getConfig();
    // Rebuild the callback URL from the registered redirect URI rather than the
    // proxied Host header, so it matches what Lenog redirected to exactly.
    const currentUrl = new URL(pending.redirectUri);
    currentUrl.search = new URL(req.originalUrl, 'http://placeholder').search;
    tokens = await client.authorizationCodeGrant(config, currentUrl, {
      pkceCodeVerifier: pending.codeVerifier,
      expectedState: pending.state,
      expectedNonce: pending.nonce,
      idTokenExpected: true,
    });
    tokenIssuedAt = Date.now();
    claims = tokens.claims();
    // Some LOS providers put profile claims in UserInfo rather than the ID token.
    // The SDK checks that UserInfo belongs to the verified ID token's subject.
    if (claims?.sub && config.serverMetadata().userinfo_endpoint) {
      const profile = await client.fetchUserInfo(config, tokens.access_token, claims.sub);
      claims = mergeProfile(claims, profile);
    }
  } catch (err) {
    if (err.code === 'OAUTH_AUTHORIZATION_RESPONSE_ERROR' && ['login_required', 'interaction_required', 'consent_required', 'account_selection_required'].includes(err.error)) {
      // A silent attempt may need the Portal's own interactive authorization.
      // Retry once there; an existing Clerk login is reused, never copied here.
      if (pending.silent) {
        if (pending.binding) req.session.reauthBinding = { ...pending.binding, startedAt: pending.startedAt };
        if (pending.background) return fail(res, 'portal_login_required', pending.returnTo);
        return res.redirect(`/api/auth/lenog/login?silent=0&returnTo=${encodeURIComponent(appReturnTo(pending.returnTo))}`);
      }
      return fail(res, 'portal_login_required', pending.returnTo);
    }
    console.error('Lenog sign-in failed:', err.code || err.name);
    return fail(res, req.query.error === 'access_denied' ? 'access_denied' : 'failed', pending.returnTo);
  }
  if (!claims?.sub) return fail(res, 'failed', pending.returnTo);
  const bound = req.session.reauthBinding || { userId: req.session.userId, ...req.session.portal };
  if (pending.binding && (bound.userId !== pending.binding.userId
      || bound.issuer !== pending.binding.issuer || bound.sub !== pending.binding.sub
      || config.serverMetadata().issuer !== pending.binding.issuer || claims.sub !== pending.binding.sub
      || Date.now() - pending.binding.ssoLoginAt >= SSO_SESSION_MAX_AGE)) {
    return fail(res, 'identity_mismatch', pending.returnTo);
  }

  let result;
  try {
    result = await linkAccount(config.serverMetadata().issuer, claims);
  } catch (error) {
    console.error('Lenog account synchronization failed:', error.code || error.name);
    return fail(res, 'account_sync', pending.returnTo);
  }
  const { user, error } = result;
  if (error) return fail(res, error, pending.returnTo);
  if (pending.binding && user.id !== pending.binding.userId) return fail(res, 'identity_mismatch', pending.returnTo);

  // Fresh session id (prevents fixation), capped at one day from sign-in.
  req.session.regenerate((err) => {
    if (err) return fail(res, 'session', pending.returnTo);
    req.session.userId = user.id;
    req.session.ssoLoginAt = pending.binding?.ssoLoginAt || Date.now();
    req.session.portal = {
      issuer: config.serverMetadata().issuer, sub: claims.sub,
      token: sealPortalToken(tokens.access_token), checkedAt: Date.now(),
      expiresAt: tokenIssuedAt + Math.min(Number(tokens.expires_in) || (pending.catalogScope ? 600 : 3600),
        pending.catalogScope ? 600 : SSO_SESSION_MAX_AGE / 1000) * 1000,
    };
    req.session.cookie.maxAge = SSO_SESSION_MAX_AGE - (Date.now() - req.session.ssoLoginAt);
    req.session.save((err) => {
      if (err) return fail(res, 'session', pending.returnTo);
      // The app opens on the right home tab for the user's role.
      res.redirect(appReturnTo(pending.returnTo));
    });
  });
});

export default router;
