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
import { SSO_SESSION_MAX_AGE, LOGIN_MAX_AGE, TOKEN_RENEWAL_LEAD } from '../sessionPolicy.js';
export { SSO_SESSION_MAX_AGE } from '../sessionPolicy.js';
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
export const PORTAL_SYNC_INTERVAL = 1000 * 60 * 5;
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
const saveSession=req=>new Promise((resolve,reject)=>req.session.save(error=>error?reject(error):resolve()));
const tokenLifetime=(tokens,catalog=false)=>{
  const seconds=Number(tokens.expires_in);
  return Math.min(Number.isFinite(seconds)&&seconds>0?seconds:(catalog?600:3600),SSO_SESSION_MAX_AGE/1000)*1000;
};
// Small provider lifetimes must still leave a usable interval after renewal.
// Explicit renew requests use this same deadline, so queued requests cannot
// each consume the next rotating refresh credential.
const renewalTime=(issuedAt,expiresAt)=>expiresAt-Math.min(TOKEN_RENEWAL_LEAD,(expiresAt-issuedAt)/2);
export const renewalDetails = session => session?.portal ? {
  expiresAt:session.portal.expiresAt,absoluteExpiresAt:session.ssoLoginAt+SSO_SESSION_MAX_AGE,
  strategy:session.portal.refreshToken?'refresh_token':'authorization_code',serverNow:Date.now(),
} : undefined;

export async function expirePortalSession(req,res,next) {
  if(!req.session)return next();
  const portal=req.session.portal,deadline=req.session.ssoLoginAt+SSO_SESSION_MAX_AGE;
  const binding=portal&&req.session.userId&&deadline>Date.now()?{
    userId:req.session.userId,issuer:portal.issuer,sub:portal.sub,ssoLoginAt:req.session.ssoLoginAt,startedAt:Date.now(),
  }:null;
  // Access-token expiry is not a new authentication session. Preserve this SID
  // and a pending PKCE transaction so concurrent responses cannot replace its
  // recovery cookie or invalidate an authorization callback already in flight.
  delete req.session.userId;delete req.session.portal;delete req.session.activeWorkAt;
  if(binding){req.session.reauthBinding=binding;req.session.cookie.maxAge=Math.min(LOGIN_MAX_AGE,deadline-Date.now());}
  else {delete req.session.reauthBinding;delete req.session.lenog;clearSessionCookie(req,res);}
  await saveSession(req);res.set('X-LENOG-Auth-Reason',binding?'access_token_expired':'absolute_session_expired');next();
}

// Credential changes and periodic UserInfo checks are coordinated on the
// server, including other tabs and other PostgreSQL application instances.
export async function refreshPortalSession(req,res,next) {
  if(!req.path.startsWith('/api/')||req.path==='/api/auth/lenog/callback'||req.path==='/api/auth/logout'
    ||(!req.session?.portal&&!req.session?.reauthBinding))return next();
  let state='active',renewalFailure;
  try{
    await req.sessionStore.withLock(req,async()=>{
      if(!req.session)return;
      let portal=req.session.portal;
      if(!portal)return;
      if(Date.now()-req.session.ssoLoginAt>=SSO_SESSION_MAX_AGE){await expirePortalSession(req,res,()=>{});return;}
      const expired=Date.now()>=portal.expiresAt;
      const renewAfter=portal.renewAfter<=portal.expiresAt?portal.renewAfter:portal.expiresAt-TOKEN_RENEWAL_LEAD;
      const due=portal.refreshToken&&(expired||Date.now()>=renewAfter);
      const backingOff=portal.refreshRetryAt>Date.now();
      if(due&&backingOff&&(expired||req.path==='/api/auth/renew')){
        renewalFailure=Object.assign(new Error('Portal renewal retry is pending'),{code:'AUTH_RENEWAL_BACKOFF'});return;
      }
      const renew=due&&!backingOff;
      let config;
      if(renew){
        try{
          config=await getConfig();
          if(config.serverMetadata().issuer!==portal.issuer)throw Object.assign(new Error('Issuer mismatch'),{code:'AUTH_IDENTITY_MISMATCH'});
          const issuedAt=Date.now(),tokens=await client.refreshTokenGrant(config,openPortalToken(portal.refreshToken));
          if(tokens.claims()?.sub&&tokens.claims().sub!==portal.sub)throw Object.assign(new Error('Identity mismatch'),{code:'AUTH_IDENTITY_MISMATCH'});
          // UserInfo verifies the new bearer subject against the bound subject.
          // This check is required even if the refresh response has no ID token.
          if(config.serverMetadata().userinfo_endpoint)await client.fetchUserInfo(config,tokens.access_token,portal.sub);
          else if(!tokens.claims()?.sub)throw Object.assign(new Error('Unverifiable refresh identity'),{code:'AUTH_IDENTITY_MISMATCH'});
          const identity=await db.prepare('SELECT user_id FROM sso_identities WHERE issuer = ? AND sub = ?').get(portal.issuer,portal.sub);
          if(identity?.user_id!==req.session.userId)throw Object.assign(new Error('Identity mismatch'),{code:'AUTH_IDENTITY_MISMATCH'});
          portal.token=sealPortalToken(tokens.access_token);
          if(tokens.refresh_token)portal.refreshToken=sealPortalToken(tokens.refresh_token);
          portal.expiresAt=Math.min(issuedAt+tokenLifetime(tokens),req.session.ssoLoginAt+SSO_SESSION_MAX_AGE);
          portal.renewAfter=renewalTime(issuedAt,portal.expiresAt);
          delete portal.refreshRetryAt;
          portal.checkedAt=Date.now();await saveSession(req);state='renewed';
        }catch(error){
          const status=error.cause?.status||error.cause?.cause?.status;
          // Client registration/authentication failures are service faults,
          // not evidence that this user's authoritative LOS session expired.
          const configurationError=['invalid_client','unauthorized_client','unsupported_grant_type','invalid_scope'].includes(error.error);
          const denied=!configurationError&&(['invalid_grant','access_denied'].includes(error.error)
            ||[401,403].includes(status)||['AUTH_IDENTITY_MISMATCH','OAUTH_WWW_AUTHENTICATE_CHALLENGE','OAUTH_JSON_ATTRIBUTE_COMPARISON_FAILED'].includes(error.code));
          if(denied){
            if(!expired&&error.code!=='AUTH_IDENTITY_MISMATCH'&&config?.serverMetadata().userinfo_endpoint){
              // Revoking a refresh credential does not by itself expire a valid
              // access token. Independently verify the existing subject/access;
              // never extend its expiry or continue past actual revocation.
              try{await client.fetchUserInfo(config,openPortalToken(portal.token),portal.sub);
                delete portal.refreshToken;portal.checkedAt=Date.now();await saveSession(req);state='reauthorization-required';return;
              }catch{/* Invalid or unverifiable existing authorization ends here. */}
            }
            await expirePortalSession(req,res,()=>{});state='reauth-required';return;
          }
          // Share failure suppression across requests, tabs, and instances too.
          // Keep credentials and their real deadlines; an outage grants no access.
          portal.refreshRetryAt=Date.now()+5000;await saveSession(req);
          // Commit the shared retry deadline before returning a 503. Throwing
          // inside withLock would roll it back on PostgreSQL.
          if(expired||req.path==='/api/auth/renew'||configurationError){renewalFailure=error;return;}
          // A failed refresh never extends token expiry. A still-valid bearer
          // may continue through the unchanged periodic authorization check.
        }
      }
      portal=req.session?.portal;if(!portal)return;
      if(Date.now()>=portal.expiresAt){await expirePortalSession(req,res,()=>{});state='reauth-required';return;}
      if(req.path.startsWith('/api/auth/lenog/')||req.path.startsWith('/api/navigation/')||Date.now()-portal.checkedAt<PORTAL_SYNC_INTERVAL)return;
      try{
        const token=openPortalToken(portal.token);config ||= await getConfig();
        if(config.serverMetadata().issuer!==portal.issuer){await expirePortalSession(req,res,()=>{});return;}
        if(!config.serverMetadata().userinfo_endpoint)return;
        const profile=await client.fetchUserInfo(config,token,portal.sub);
        const identity=await db.prepare('SELECT user_id FROM sso_identities WHERE issuer = ? AND sub = ?').get(portal.issuer,portal.sub);
        if(identity?.user_id!==req.session.userId){await expirePortalSession(req,res,()=>{});return;}
        const result=await linkAccount(portal.issuer,profile);
        if(result.error){await expirePortalSession(req,res,()=>{});return;}
        portal.checkedAt=Date.now();await saveSession(req);
      }catch(error){
        const status=error.cause?.status||error.cause?.cause?.status;
        if([401,403].includes(status)||error.code==='OAUTH_WWW_AUTHENTICATE_CHALLENGE'||error.code==='OAUTH_JSON_ATTRIBUTE_COMPARISON_FAILED'){
          await expirePortalSession(req,res,()=>{});state='reauth-required';return;
        }
        throw error;
      }
    });
    if(renewalFailure)throw renewalFailure;
    res.set('X-LENOG-Auth-State',req.session?.userId?state:'reauth-required');next();
  }catch(error){
    // Storage conflicts, network failures and provider outages are unavailable,
    // not evidence that an authenticated user signed out.
    res.set('X-LENOG-Auth-Reason',error.code==='SESSION_WRITE_CONFLICT'?'concurrent_session_change':'portal_unavailable');
    res.set('Retry-After','5');
    res.status(503).json({code:'SESSION_TEMPORARILY_UNAVAILABLE',error:'Authentication is temporarily unavailable. Your work is retained; please retry.'});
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
      ...(tokens.refresh_token?{refreshToken:sealPortalToken(tokens.refresh_token)}:{}),
      expiresAt: Math.min(tokenIssuedAt+tokenLifetime(tokens,pending.catalogScope),req.session.ssoLoginAt+SSO_SESSION_MAX_AGE),
    };
    req.session.portal.renewAfter=renewalTime(tokenIssuedAt,req.session.portal.expiresAt);
    req.session.cookie.maxAge = SSO_SESSION_MAX_AGE - (Date.now() - req.session.ssoLoginAt);
    req.session.save((err) => {
      if (err) return fail(res, 'session', pending.returnTo);
      // The app opens on the right home tab for the user's role.
      res.redirect(appReturnTo(pending.returnTo));
    });
  });
});

export default router;
