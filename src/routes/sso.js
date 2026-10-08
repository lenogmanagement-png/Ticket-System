// Lenog single sign-on (OpenID Connect, authorization code + PKCE).
// Lenog is the primary identity provider; existing staff login is a recovery path.
//
//   GET /api/auth/lenog/login     — opened by the Lenog home-page tile
//   GET /api/auth/lenog/callback  — Lenog redirects back here (SSO_REDIRECT_URI)
//
// Env: SSO_ISSUER, SSO_CLIENT_ID, SSO_CLIENT_SECRET, and optionally SSO_REDIRECT_URI
// (defaults to this host's /api/auth/lenog/callback, which must be registered in Lenog).
import { Router } from 'express';
import * as client from 'openid-client';
import db from '../db.js';

const router = Router();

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

const env = () => ({
  issuer: process.env.SSO_ISSUER,
  clientId: process.env.SSO_CLIENT_ID,
  clientSecret: process.env.SSO_CLIENT_SECRET,
});
export const ssoConfigured = () => Object.values(env()).every(Boolean);

// Only return to app pages, never an external site or another auth endpoint.
export function appReturnTo(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return '/';
  let url;
  try { url = new URL(value, 'http://ticketing.local'); } catch { return '/'; }
  if (url.origin !== 'http://ticketing.local' || !['/', '/index.html', '/submitted.html'].includes(url.pathname)) return '/';
  url.searchParams.delete('sso_error');
  url.searchParams.delete('login');
  return url.pathname + url.search;
}

// The callback URL Lenog redirects back to. Behind Replit's proxy ('trust proxy'),
// req.protocol is https and the Host header is the public dev or published domain.
const redirectUriFor = (req) =>
  process.env.SSO_REDIRECT_URI || `${req.protocol}://${req.get('host')}/api/auth/lenog/callback`;

// Discovery is fetched once and cached; a failed attempt is retried on the next login.
let configPromise = null;
function getConfig() {
  if (!configPromise) {
    const { issuer, clientId, clientSecret } = env();
    configPromise = client.discovery(new URL(issuer), clientId, clientSecret).catch((err) => {
      configPromise = null;
      throw err;
    });
  }
  return configPromise;
}

// Back to the login page with a short error code the frontend turns into a message.
const fail = (res, code) => res.redirect(`/?sso_error=${encodeURIComponent(code)}`);

router.get('/login', async (req, res) => {
  const returnTo = appReturnTo(req.query.returnTo);
  if (req.user) return res.redirect(returnTo);
  if (!ssoConfigured()) return fail(res, 'not_configured');
  let config;
  try {
    config = await getConfig();
  } catch (err) {
    console.error('Lenog discovery failed:', err);
    return fail(res, 'unavailable');
  }

  const redirectUri = redirectUriFor(req);
  const codeVerifier = client.randomPKCECodeVerifier();
  const state = client.randomState();
  const nonce = client.randomNonce();
  const url = client.buildAuthorizationUrl(config, {
    redirect_uri: redirectUri,
    scope: 'openid email profile',
    response_type: 'code',
    code_challenge: await client.calculatePKCECodeChallenge(codeVerifier),
    code_challenge_method: 'S256',
    state,
    nonce,
    ...(req.query.silent === '1' ? { prompt: 'none' } : {}),
  });

  req.session.lenog = { codeVerifier, state, nonce, redirectUri, returnTo };
  req.session.save((err) => {
    if (err) return fail(res, 'session');
    res.redirect(url.href);
  });
});

// Find or create the local account for a verified Lenog identity. Returns
// { user } or { error } for accounts this app has rejected or deleted.
// Lenog's access grant counts as approval, but never raises a role.
const linkAccount = db.transaction((issuer, claims) => {
  const email = String(claims.email || '').trim().toLowerCase();
  const name = String(claims.name || '').trim() || email;

  const linked = db
    .prepare('SELECT u.* FROM sso_identities i JOIN users u ON u.id = i.user_id WHERE i.issuer = ? AND i.sub = ?')
    .get(issuer, claims.sub);
  const existingEmail = !linked && email && db.prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE').get(email);
  // A signed but unverified email must not take over an existing local identity.
  if (existingEmail && claims.email_verified !== true) return { error: 'unverified_email' };
  let user = linked || existingEmail;

  if (!user) {
    if (!email) return { error: 'no_email' };
    // Retain the existing NOT NULL schema without generating a local password.
    const unusableHash = '!lenog-sso';
    const { lastInsertRowid } = db
      .prepare("INSERT INTO users (name, email, password_hash, role, status) VALUES (?, ?, ?, 'user', 'active')")
      .run(name, email, unusableHash);
    user = db.prepare('SELECT * FROM users WHERE id = ?').get(lastInsertRowid);
  }

  if (user.deleted_at) return { error: 'deleted' };
  if (user.status === 'rejected') return { error: 'rejected' };
  // An account already tied to a different Lenog identity is not re-linked by email.
  if (!linked && db.prepare('SELECT 1 FROM sso_identities WHERE issuer = ? AND user_id = ?').get(issuer, user.id)) {
    return { error: 'identity_mismatch' };
  }

  if (user.status === 'pending') {
    db.prepare("UPDATE users SET status = 'active', reviewed_by = NULL, reviewed_at = datetime('now') WHERE id = ?")
      .run(user.id);
  }
  if (!linked) {
    db.prepare('INSERT INTO sso_identities (issuer, sub, user_id) VALUES (?, ?, ?)').run(issuer, claims.sub, user.id);
  }
  return { user };
});

router.get('/callback', async (req, res) => {
  const pending = req.session.lenog;
  delete req.session.lenog;
  if (!ssoConfigured()) return fail(res, 'not_configured');
  if (!pending) return fail(res, 'expired');

  let claims;
  let config;
  try {
    config = await getConfig();
    // Rebuild the callback URL from the registered redirect URI rather than the
    // proxied Host header, so it matches what Lenog redirected to exactly.
    const currentUrl = new URL(pending.redirectUri);
    currentUrl.search = new URL(req.originalUrl, 'http://placeholder').search;
    const tokens = await client.authorizationCodeGrant(config, currentUrl, {
      pkceCodeVerifier: pending.codeVerifier,
      expectedState: pending.state,
      expectedNonce: pending.nonce,
      idTokenExpected: true,
    });
    claims = tokens.claims();
    // Some LOS providers put profile claims in UserInfo rather than the ID token.
    // The SDK checks that UserInfo belongs to the verified ID token's subject.
    if (claims?.sub && config.serverMetadata().userinfo_endpoint && (!claims.email || claims.email_verified === undefined)) {
      const profile = await client.fetchUserInfo(config, tokens.access_token, claims.sub);
      claims = {
        ...claims,
        email: profile.email ?? claims.email,
        email_verified: profile.email_verified ?? claims.email_verified,
        name: profile.name ?? claims.name,
      };
    }
  } catch (err) {
    if (err.code === 'OAUTH_AUTHORIZATION_RESPONSE_ERROR' && ['login_required', 'interaction_required', 'consent_required', 'account_selection_required'].includes(err.error)) {
      return fail(res, 'portal_login_required');
    }
    console.error('Lenog sign-in failed:', err);
    return fail(res, req.query.error === 'access_denied' ? 'access_denied' : 'failed');
  }
  if (!claims?.sub) return fail(res, 'failed');

  const { user, error } = linkAccount(config.serverMetadata().issuer, claims);
  if (error) return fail(res, error);

  // Fresh session id (prevents fixation), capped at one day from sign-in.
  req.session.regenerate((err) => {
    if (err) return fail(res, 'session');
    req.session.userId = user.id;
    req.session.ssoLoginAt = Date.now();
    req.session.cookie.maxAge = SSO_SESSION_MAX_AGE;
    req.session.save((err) => {
      if (err) return fail(res, 'session');
      // The app opens on the right home tab for the user's role.
      res.redirect(appReturnTo(pending.returnTo));
    });
  });
});

export default router;
