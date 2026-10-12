import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import https from 'node:https';
import http from 'node:http';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { PUBLISHED_SSO_CALLBACK } from '../src/ssoDeployment.js';
import { PROTECTED_PORTAL_IDENTITY } from '../src/protectedAdmin.js';

const ONE_DAY_MS = 1000 * 60 * 60 * 24;
const b64url = (buf) => Buffer.from(buf).toString('base64url');

const freePort = async () => {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
};

// A minimal OpenID Connect provider standing in for Lenog: discovery, JWKS, and a
// token endpoint that checks client auth + PKCE and issues ES256 ID tokens.
async function startMockLenog(root, { clientId, clientSecret, publicIssuer }) {
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', join(root, 'tls.key'), '-out', join(root, 'tls.crt'), '-days', '1', '-subj', '/CN=127.0.0.1',
  ], { stdio: 'ignore' });
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test', alg: 'ES256', use: 'sig' };
  const codes = new Map();
  const profiles = new Map();
  const userInfoStatuses = new Map();
  const port = await freePort();
  const networkOrigin = `https://127.0.0.1:${port}`;
  const issuer = publicIssuer || `${networkOrigin}/api`;

  const idToken = (claims) => {
    const now = Math.floor(Date.now() / 1000);
    const header = b64url(JSON.stringify({ alg: 'ES256', kid: 'test', typ: 'JWT' }));
    const payload = b64url(JSON.stringify({ iss: issuer, aud: clientId, iat: now, exp: now + 600, ...claims }));
    const sig = sign('sha256', Buffer.from(`${header}.${payload}`), { key: privateKey, dsaEncoding: 'ieee-p1363' });
    return `${header}.${payload}.${b64url(sig)}`;
  };

  const server = https.createServer(
    { key: readFileSync(join(root, 'tls.key')), cert: readFileSync(join(root, 'tls.crt')) },
    async (req, res) => {
      const json = (status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(body));
      };
      if (req.url === '/api/.well-known/openid-configuration') {
        return json(200, {
          issuer,
          authorization_endpoint: `${issuer}/oidc/auth`,
          token_endpoint: `${issuer}/oidc/token`,
          jwks_uri: `${issuer}/oidc/jwks`,
          userinfo_endpoint: `${issuer}/oidc/userinfo`,
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['ES256'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
          authorization_response_iss_parameter_supported: true,
        });
      }
      if (req.url === '/api/oidc/jwks') return json(200, { keys: [jwk] });
      if (req.url === '/api/oidc/userinfo') {
        const profile = profiles.get((req.headers.authorization || '').replace(/^Bearer /, ''));
        const forcedStatus = userInfoStatuses.get(profile?.sub);
        if (forcedStatus) return json(forcedStatus, { error: 'portal_status' });
        return profile ? json(200, profile) : json(401, { error: 'invalid_token' });
      }
      if (req.url === '/api/oidc/token' && req.method === 'POST') {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const form = new URLSearchParams(raw);
        const basic = Buffer.from((req.headers.authorization || '').replace(/^Basic /, ''), 'base64').toString();
        // client_secret_basic or client_secret_post, as Lenog allows.
        const [id, secret] = req.headers.authorization
          ? basic.split(':').map(decodeURIComponent)
          : [form.get('client_id'), form.get('client_secret')];
        const grant = codes.get(form.get('code'));
        codes.delete(form.get('code')); // single-use
        const challenge = b64url(createHash('sha256').update(form.get('code_verifier') || '').digest());
        if (id !== clientId || secret !== clientSecret) return json(401, { error: 'invalid_client' });
        if (!grant || grant.challenge !== challenge || grant.redirectUri !== form.get('redirect_uri')) {
          return json(400, { error: 'invalid_grant' });
        }
        const accessToken = randomUUID();
        profiles.set(accessToken, grant.profile || grant.claims);
        return json(200, {
          access_token: accessToken,
          token_type: 'Bearer',
          expires_in: 600,
          id_token: idToken({ nonce: grant.nonce, ...grant.claims }),
        });
      }
      json(404, { error: 'not_found' });
    }
  );
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');

  // "Signs in" at Lenog: turns an authorization URL into the callback query string.
  const authorize = (authUrl, claims) => {
    const p = new URL(authUrl).searchParams;
    assert.equal(p.get('response_type'), 'code');
    assert.equal(p.get('code_challenge_method'), 'S256');
    assert.equal(p.get('scope'), 'openid email profile');
    assert.ok(p.get('state') && p.get('nonce'));
    const code = randomUUID();
    const { userinfo, ...tokenClaims } = claims;
    codes.set(code, { claims: { email_verified: true, ...tokenClaims }, profile: userinfo, nonce: p.get('nonce'), challenge: p.get('code_challenge'), redirectUri: p.get('redirect_uri') });
    return new URLSearchParams({ code, state: p.get('state'), iss: issuer }).toString();
  };

  return {
    issuer, networkOrigin, authorize,
    updateProfile(sub, changes) {
      for (const [token, profile] of profiles) if (profile.sub === sub) profiles.set(token, { ...profile, ...changes });
    },
    revoke(sub) { for (const [token, profile] of profiles) if (profile.sub === sub) profiles.delete(token); },
    setUserInfoStatus(sub, status) { status ? userInfoStatuses.set(sub, status) : userInfoStatuses.delete(sub); },
    accessTokens() { return [...profiles.keys()]; },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('Lenog SSO links, creates and approves accounts, and caps sessions at one day', async (t) => {
  // Run the real app against an isolated database, never the workspace's accounts.
  const root = mkdtempSync(join(tmpdir(), 'ticketing-sso-'));
  cpSync(new URL('../src', import.meta.url), join(root, 'src'), { recursive: true });
  cpSync(new URL('../server.js', import.meta.url), join(root, 'server.js'));
  cpSync(new URL('../package.json', import.meta.url), join(root, 'package.json'));
  cpSync(new URL('../public', import.meta.url), join(root, 'public'), { recursive: true });
  symlinkSync(new URL('../node_modules', import.meta.url).pathname, join(root, 'node_modules'), 'dir');
  const { default: db } = await import(pathToFileURL(join(root, 'src/db.js')));

  const clientId = 'ticketing-test';
  const clientSecret = 'test-client-secret';
  const lenog = await startMockLenog(root, { clientId, clientSecret });
  // Redirect only the isolated fixture's pinned issuer to the mock provider.
  const protectionFile = join(root, 'src/protectedAdmin.js');
  writeFileSync(protectionFile, readFileSync(protectionFile, 'utf8').replace(
    JSON.stringify(PROTECTED_PORTAL_IDENTITY.issuer).slice(1, -1), lenog.issuer));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;

  const server = spawn(process.execPath, [join(root, 'server.js')], {
    env: {
      ...process.env,
      PORT: String(port),
      NODE_ENV: 'test', REPLIT_DEPLOYMENT: '0', SSO_REDIRECT_URI: '',
      SESSION_SECRET: 'isolated-test-secret',
      SSO_ISSUER: lenog.issuer,
      SSO_CLIENT_ID: clientId,
      SSO_CLIENT_SECRET: clientSecret,
      NODE_TLS_REJECT_UNAUTHORIZED: '0', // mock Lenog uses a throwaway self-signed cert
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverErrors = '';
  server.stderr.on('data', (d) => (serverErrors += d));
  t.after(async () => {
    if (serverErrors) t.diagnostic(serverErrors);
    if (server.exitCode === null) {
      server.kill();
      await once(server, 'exit');
    }
    await lenog.close();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    server.stdout.once('data', resolve);
    server.once('exit', (code) => reject(new Error(`Server exited with ${code}`)));
  });

  const get = async (path, cookie) => {
    const res = await fetch(`${base}${path}`, { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {} });
    const setCookie = res.headers.get('set-cookie');
    return { status: res.status, location: res.headers.get('location'), setCookie, cookie: setCookie?.split(';')[0], body: await res.text() };
  };
  const me = async (cookie) => {
    const res = await fetch(`${base}/api/auth/me`, { headers: { Cookie: cookie } });
    return { status: res.status, body: await res.json() };
  };
  // Full round trip: tile → Lenog → callback. Returns the callback response.
  const signIn = async (claims) => {
    const start = await get('/api/auth/lenog/login');
    assert.equal(start.status, 302);
    assert.ok(start.location.startsWith(`${lenog.issuer}/oidc/auth?`), start.location);
    assert.equal(new URL(start.location).searchParams.get('prompt'), 'none');
    return get(`/api/auth/lenog/callback?${lenog.authorize(start.location, claims)}`, start.cookie);
  };
  const addUser = (email, role, status) =>
    db.prepare('INSERT INTO users (name, email, password_hash, role, status) VALUES (?, ?, ?, ?, ?)')
      .run(email, email, bcrypt.hashSync('pw-123456', 4), role, status).lastInsertRowid;
  const identities = (userId) => db.prepare('SELECT issuer, sub FROM sso_identities WHERE user_id = ?').all(userId);

  const profileOnly = await signIn({ sub: 'profile-only', userinfo: {
    sub: 'profile-only', email: 'profile@example.com', name: 'LOS Profile', email_verified: true,
  } });
  assert.equal((await me(profileOnly.cookie)).body.user.email, 'profile@example.com');
  const wrongProfile = await signIn({ sub: 'signed-sub', userinfo: {
    sub: 'another-sub', email: 'wrong-profile@example.com', email_verified: true,
  } });
  assert.equal(wrongProfile.location, '/?sso_error=failed');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE email = 'wrong-profile@example.com'").get().n, 0);

  // Readiness probes receive 200 without following SSO or creating a session.
  const readiness = await get('/');
  assert.equal(readiness.status, 200);
  assert.equal(readiness.location, null);
  assert.equal(readiness.setCookie, null);

  // Browsers start automatic SSO from the landing page and retain the requested page.
  const entry = await get('/?view=mine');
  const silentLoginUrl = '/api/auth/lenog/login?silent=1&returnTo=%2F%3Fview%3Dmine';
  assert.equal(entry.status, 200);
  assert.equal(entry.location, null);
  assert.ok(entry.body.includes(`window.location.replace(${JSON.stringify(silentLoginUrl)})`));
  const silent = await get(silentLoginUrl);
  assert.equal(new URL(silent.location).searchParams.get('prompt'), 'none');
  const silentCallback = await get(`/api/auth/lenog/callback?${lenog.authorize(silent.location, {
    sub: 'sub-silent', email: 'silent@example.com', name: 'Portal User',
  })}`, silent.cookie);
  assert.equal(silentCallback.location, '/?view=mine');
  assert.equal((await me(silentCallback.cookie)).status, 200);
  assert.equal((await get('/?view=mine', silentCallback.cookie)).status, 200);
  assert.equal((await get('/api/auth/lenog/login?returnTo=//evil.example', silentCallback.cookie)).location, '/');

  // No separate registration; the API must not create a local identity.
  const usersBeforeRegistration = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  const registration = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Local', email: 'local@example.com', password: 'local-password' }),
  });
  assert.equal(registration.status, 410);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, usersBeforeRegistration);

  // Silent authorization falls back once to Portal authorization, preserving the page.
  const noSession = await get('/api/auth/lenog/login?silent=1&returnTo=%2F%3Fview%3Dmine');
  const params = new URL(noSession.location).searchParams;
  const denied = await get(`/api/auth/lenog/callback?${new URLSearchParams({
    error: 'login_required', state: params.get('state'), iss: lenog.issuer,
  })}`, noSession.cookie);
  assert.equal(denied.location, '/api/auth/lenog/login?silent=0&returnTo=%2F%3Fview%3Dmine');
  const interactive = await get(denied.location, denied.cookie || noSession.cookie);
  const interactiveParams = new URL(interactive.location).searchParams;
  assert.equal(interactiveParams.get('prompt'), null);
  const interactiveDenied = await get(`/api/auth/lenog/callback?${new URLSearchParams({
    error: 'login_required', state: interactiveParams.get('state'), iss: lenog.issuer,
  })}`, interactive.cookie || denied.cookie || noSession.cookie);
  assert.equal(interactiveDenied.location, '/?view=mine&sso_error=portal_login_required');
  const errorPage = await get(interactiveDenied.location, noSession.cookie);
  assert.equal(errorPage.status, 200);
  assert.ok(!errorPage.body.includes('window.location.replace('));

  // A provider requiring consent can reuse Clerk sign-in without Ticketing login.
  const consentStart = await get('/api/auth/lenog/login?returnTo=%2Fsubmitted.html%3Fid%3D7');
  const consentParams = new URL(consentStart.location).searchParams;
  const consent = await get(`/api/auth/lenog/callback?${new URLSearchParams({
    error: 'consent_required', state: consentParams.get('state'), iss: lenog.issuer,
  })}`, consentStart.cookie);
  const consentInteractive = await get(consent.location, consent.cookie || consentStart.cookie);
  const consentCompleted = await get(`/api/auth/lenog/callback?${lenog.authorize(consentInteractive.location, {
    sub: 'sub-silent', email: 'silent@example.com',
  })}`, consentInteractive.cookie || consent.cookie || consentStart.cookie);
  assert.equal(consentCompleted.location, '/submitted.html?id=7');
  assert.equal((await me(consentCompleted.cookie)).status, 200);
  assert.equal((await get('/?login=admin')).status, 200);

  const detailStart = await get('/api/auth/lenog/login?returnTo=%2Fsubmitted.html%3Fid%3D7');
  const detail = await get(`/api/auth/lenog/callback?${lenog.authorize(detailStart.location, {
    sub: 'sub-silent', email: 'silent@example.com',
  })}`, detailStart.cookie);
  assert.equal(detail.location, '/submitted.html?id=7');

  // New person: an active account with the lowest role, linked on sub.
  const created = await signIn({ sub: 'sub-new', email: 'New.Person@Example.com', name: 'New Person', department: 'HR', user_id: 123 });
  assert.equal(created.status, 302);
  assert.equal(created.location, '/');
  const cookieMaxAge = Number(created.setCookie.match(/Max-Age=(\d+)/i)?.[1] ?? NaN);
  const expires = Date.parse(created.setCookie.match(/Expires=([^;]+)/)[1]);
  assert.ok(cookieMaxAge === 86400 || Math.abs(expires - (Date.now() + ONE_DAY_MS)) < 60_000, created.setCookie);
  const newUser = (await me(created.cookie)).body.user;
  assert.deepEqual({ email: newUser.email, name: newUser.name, role: newUser.role },
    { email: 'new.person@example.com', name: 'New Person', role: 'user' });
  assert.equal(db.prepare('SELECT status FROM users WHERE id = ?').get(newUser.id).status, 'active');
  assert.equal(newUser.department, 'HR');
  assert.equal(newUser.portal_user_id, '123');
  assert.ok(newUser.portal_synced_at);
  assert.equal(db.prepare('SELECT password_hash FROM users WHERE id = ?').get(newUser.id).password_hash, '!lenog-sso');
  assert.deepEqual(identities(newUser.id), [{ issuer: lenog.issuer, sub: 'sub-new' }]);

  // The session row expires with the cookie (one day), not at 30 days.
  const sid = decodeURIComponent(created.cookie.split('=')[1]).slice(2).split('.')[0];
  const row = db.prepare('SELECT expires, data FROM sessions WHERE sid = ?').get(sid);
  assert.ok(Math.abs(row.expires - (Date.now() + ONE_DAY_MS)) < 60_000);
  assert.doesNotMatch(row.data, /codeVerifier|nonce/);

  // The SSO-created account can't be used with password login.
  const pw = await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'new.person@example.com', password: '' }),
  });
  assert.equal(pw.status, 401);

  // Signing in again finds the account by sub, even if the email changed at Lenog.
  const again = await signIn({ sub: 'sub-new', email: 'renamed@example.com', name: 'New Person' });
  assert.equal((await me(again.cookie)).body.user.id, newUser.id);

  // Existing admin, matched by email: keeps their role, no portal restriction.
  const adminId = addUser('boss@example.com', 'admin', 'active');
  const adminHash = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(adminId).password_hash;
  const unverified = await signIn({ sub: 'unverified-admin', email: 'boss@example.com', email_verified: false });
  assert.equal(unverified.location, '/?sso_error=unverified_email');
  assert.deepEqual(identities(adminId), []);
  const admin = await signIn({ sub: 'sub-admin', email: 'boss@example.com', name: 'Boss' });
  assert.equal((await me(admin.cookie)).body.user.role, 'admin');
  assert.equal((await me(admin.cookie)).body.user.id, adminId);
  assert.equal(db.prepare('SELECT password_hash FROM users WHERE id = ?').get(adminId).password_hash, adminHash);
  assert.deepEqual(identities(adminId), [{ issuer: lenog.issuer, sub: 'sub-admin' }]);

  // Pending sign-up: Lenog access approves it.
  const pendingId = addUser('waiting@example.com', 'user', 'pending');
  const pending = await signIn({ sub: 'sub-pending', email: 'waiting@example.com', name: 'Waiting' });
  assert.equal((await me(pending.cookie)).status, 200);
  assert.equal(db.prepare('SELECT status FROM users WHERE id = ?').get(pendingId).status, 'active');

  // Rejected and deleted accounts stay blocked and are not linked.
  const rejectedId = addUser('nope@example.com', 'user', 'rejected');
  const rejected = await signIn({ sub: 'sub-rejected', email: 'nope@example.com', name: 'Nope' });
  assert.equal(rejected.location, '/?sso_error=rejected');
  assert.deepEqual(identities(rejectedId), []);
  const deletedId = addUser('gone@example.com', 'personnel', 'active');
  db.prepare("UPDATE users SET deleted_at = datetime('now') WHERE id = ?").run(deletedId);
  const deleted = await signIn({ sub: 'sub-deleted', email: 'gone@example.com', name: 'Gone' });
  assert.equal(deleted.location, '/?sso_error=deleted');

  // A second Lenog identity can't take over an already-linked account by email.
  const takeover = await signIn({ sub: 'sub-other', email: 'boss@example.com', name: 'Impostor' });
  assert.equal(takeover.location, '/?sso_error=identity_mismatch');

  // Case-insensitive email collisions in legacy data must not capture either account.
  const caseA = addUser('Collision@example.com', 'admin', 'active');
  const caseB = addUser('collision@example.com', 'user', 'active');
  const collision = await signIn({ sub: 'sub-collision', email: 'COLLISION@example.com' });
  assert.equal(collision.location, '/?sso_error=identity_mismatch');
  assert.deepEqual(identities(caseA), []);
  assert.deepEqual(identities(caseB), []);

  // Tampered state is refused.
  const start = await get('/api/auth/lenog/login');
  const query = new URLSearchParams(lenog.authorize(start.location, { sub: 'sub-x', email: 'x@example.com' }));
  query.set('state', 'forged');
  const forged = await get(`/api/auth/lenog/callback?${query}`, start.cookie);
  assert.equal(forged.location, '/?sso_error=failed');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE email = 'x@example.com'").get().n, 0);

  // An attacker cannot turn an invalid state into an automatic interactive retry.
  const errorStart = await get('/api/auth/lenog/login');
  const forgedError = await get(`/api/auth/lenog/callback?${new URLSearchParams({
    error: 'login_required', state: 'forged', iss: lenog.issuer,
  })}`, errorStart.cookie);
  assert.equal(forgedError.location, '/?sso_error=failed');

  const timedOut = await get('/api/auth/lenog/login?returnTo=%2F%3Fview%3Dmine');
  const timedOutSid = decodeURIComponent(timedOut.cookie.split('=')[1]).slice(2).split('.')[0];
  const timedOutSession = JSON.parse(db.prepare('SELECT data FROM sessions WHERE sid = ?').get(timedOutSid).data);
  timedOutSession.lenog.startedAt = Date.now() - 11 * 60 * 1000;
  db.prepare('UPDATE sessions SET data = ? WHERE sid = ?').run(JSON.stringify(timedOutSession), timedOutSid);
  const timedOutResult = await get(`/api/auth/lenog/callback?${lenog.authorize(timedOut.location, {
    sub: 'timed-out', email: 'timed-out@example.com',
  })}`, timedOut.cookie);
  assert.equal(timedOutResult.location, '/?view=mine&sso_error=expired');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE email = 'timed-out@example.com'").get().n, 0);

  // A response claiming a different issuer (RFC 9207 iss) is refused.
  const start2 = await get('/api/auth/lenog/login');
  const mixUp = new URLSearchParams(lenog.authorize(start2.location, { sub: 'sub-y', email: 'y@example.com' }));
  mixUp.set('iss', 'https://evil.example/api');
  assert.equal((await get(`/api/auth/lenog/callback?${mixUp}`, start2.cookie)).location, '/?sso_error=failed');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE email = 'y@example.com'").get().n, 0);

  // Callback without a login in progress (e.g. replayed link) is refused.
  assert.equal((await get('/api/auth/lenog/callback?code=abc&state=def')).location, '/?sso_error=expired');

  // Absolute cap: one day after sign-in the session ends, even if still active.
  const capped = await signIn({ sub: 'sub-new', email: 'renamed@example.com' });
  const cappedSid = decodeURIComponent(capped.cookie.split('=')[1]).slice(2).split('.')[0];
  const data = JSON.parse(db.prepare('SELECT data FROM sessions WHERE sid = ?').get(cappedSid).data);
  data.ssoLoginAt = Date.now() - ONE_DAY_MS - 1000;
  db.prepare('UPDATE sessions SET data = ? WHERE sid = ?').run(JSON.stringify(data), cappedSid);
  assert.equal((await me(capped.cookie)).status, 401);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE sid = ?').get(cappedSid).n, 0);

  const request = (path, cookie, method = 'GET', body) => fetch(`${base}/api${path}`, {
    method, headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const forceSync = (cookie, change = (session) => { session.portal.checkedAt = 0; }) => {
    const sessionId = decodeURIComponent(cookie.split('=')[1]).slice(2).split('.')[0];
    const session = JSON.parse(db.prepare('SELECT data FROM sessions WHERE sid = ?').get(sessionId).data);
    change(session);
    db.prepare('UPDATE sessions SET data = ? WHERE sid = ?').run(JSON.stringify(session), sessionId);
  };

  // New Portal users need no approval or password and have all requester capabilities.
  const requester = await signIn({ sub: 'new-portal-user', email: 'portal-requester@example.com', name: 'Portal Requester', department: 'Finance', role: 'admin' });
  const requesterProfile = (await me(requester.cookie)).body.user;
  assert.equal(requesterProfile.role, 'user'); // profile claims never elevate permissions
  assert.equal(requesterProfile.portal_user_id, 'new-portal-user');
  const inquiry = { title: 'Portal inquiry', description: 'Please review', category: 'System Failure' };
  const ticketResponse = await request('/tickets', requester.cookie, 'POST', inquiry);
  assert.equal(ticketResponse.status, 201);
  const ticket = (await ticketResponse.json()).ticket;
  assert.equal(ticket.department, 'Finance');
  assert.equal(ticket.created_by, requesterProfile.id);
  const stranger = await signIn({ sub: 'other-requester', email: 'other-requester@example.com' });
  const managerId = addUser('manager@example.com', 'personnel', 'active');
  const manager = await signIn({ sub: 'portal-manager', email: 'manager@example.com' });
  for (const cookie of [requester.cookie, manager.cookie, admin.cookie]) {
    const comment = await request(`/tickets/${ticket.id}/comments`, cookie, 'POST', { body: 'Status update <script>alert(1)</script>' });
    assert.equal(comment.status, 201);
    assert.equal((await comment.json()).comment.author_id, (await me(cookie)).body.user.id);
    assert.equal((await request(`/tickets/${ticket.id}/comments`, cookie)).status, 200);
    assert.equal((await request('/tickets', cookie, 'POST', { ...inquiry, department: 'HR' })).status, 201);
  }
  assert.equal((await request(`/tickets/${ticket.id}/comments`)).status, 401);
  assert.equal((await request(`/tickets/${ticket.id}/comments`, stranger.cookie)).status, 403);
  assert.equal((await request(`/tickets/${ticket.id}/comments`, stranger.cookie, 'POST', { body: 'Forbidden' })).status, 403);
  for (const body of ['', '   ', 'x'.repeat(5001), ['invalid']]) {
    assert.equal((await request(`/tickets/${ticket.id}/comments`, requester.cookie, 'POST', { body })).status, 400);
  }
  assert.equal((await request('/tickets/999999/comments', requester.cookie)).status, 404);
  const thread = await (await request(`/tickets/${ticket.id}/comments`, requester.cookie)).json();
  assert.equal(thread.comments.length, 3);
  const ownTickets = await (await request('/tickets?mine=1', requester.cookie)).json();
  assert.ok(ownTickets.tickets.every((item) => item.created_by === requesterProfile.id));
  assert.equal(ownTickets.tickets.find((item) => item.id === ticket.id).comment_count, 3);
  assert.equal((await request(`/tickets/${ticket.id}/acknowledge`, admin.cookie, 'POST', {})).status, 200);
  assert.equal((await (await request(`/tickets/${ticket.id}`, requester.cookie)).json()).ticket.status, 'Acknowledged');
  const history = await (await request(`/tickets/${ticket.id}/history`, requester.cookie)).json();
  assert.equal(history.events.filter((event) => event.action === 'comment').length, 3);

  // Personnel handle another user's ticket; lifecycle ordering and ownership stay enforced.
  assert.equal((await request(`/tickets/${ticket.id}/start`, requester.cookie, 'POST', {})).status, 403);
  assert.equal((await request(`/tickets/${ticket.id}/close`, manager.cookie, 'POST', {})).status, 409);
  assert.equal((await request(`/tickets/${ticket.id}/start`, manager.cookie, 'POST', {})).status, 200);
  assert.equal((await request(`/tickets/${ticket.id}/complete`, manager.cookie, 'POST', { note: 'Resolved by personnel' })).status, 200);
  const completed = (await (await request(`/tickets/${ticket.id}`, requester.cookie)).json()).ticket;
  assert.equal(completed.completed_by, managerId);
  assert.equal(completed.resolution_note, 'Resolved by personnel');
  assert.ok(completed.actions.includes('close'));
  assert.equal((await request(`/tickets/${ticket.id}/close`, stranger.cookie, 'POST', {})).status, 403);
  assert.equal((await request(`/tickets/${ticket.id}/close`, requester.cookie, 'POST', {})).status, 200);
  assert.equal((await request(`/tickets/${ticket.id}/reopen`, manager.cookie, 'POST', {})).status, 200);
  assert.equal((await request(`/tickets/${ticket.id}/complete`, manager.cookie, 'POST', {})).status, 200);
  assert.equal((await request(`/tickets/${ticket.id}/close`, manager.cookie, 'POST', {})).status, 200);
  const managed = await request('/tickets', requester.cookie, 'POST', inquiry);
  const managedTicket = (await managed.json()).ticket;
  assert.equal((await request(`/tickets/${managedTicket.id}/acknowledge`, manager.cookie, 'POST', {})).status, 200);
  assert.equal((await (await request(`/tickets/${managedTicket.id}`, requester.cookie)).json()).ticket.assigned_to, managerId);
  assert.equal((await request(`/tickets/${managedTicket.id}`, manager.cookie, 'DELETE')).status, 403);
  assert.equal((await request('/users', manager.cookie)).status, 403);
  assert.equal((await request(`/users/${requesterProfile.id}/role`, manager.cookie, 'PATCH', { role: 'admin' })).status, 403);
  const managedHistory = (await (await request(`/tickets/${ticket.id}/history`, requester.cookie)).json()).events;
  assert.deepEqual(managedHistory.filter((event) => event.action !== 'comment').map((event) => event.action),
    ['submit', 'acknowledge', 'start', 'complete', 'close', 'reopen', 'complete', 'close']);

  // Periodic access checks update Portal profiles and preserve local staff roles.
  lenog.updateProfile('portal-manager', { name: 'Updated Manager', department: 'Sales', email: 'updated-manager@example.com', user_id: 'LOS-manager', email_verified: true });
  forceSync(manager.cookie);
  const updated = (await me(manager.cookie)).body.user;
  assert.equal(updated.name, 'Updated Manager');
  assert.equal(updated.email, 'updated-manager@example.com');
  assert.equal(updated.department, 'Sales');
  assert.equal(updated.portal_user_id, 'LOS-manager');
  assert.equal(updated.id, managerId);
  assert.equal(updated.role, 'personnel');
  lenog.updateProfile('portal-manager', { email: 'boss@example.com', email_verified: true });
  forceSync(manager.cookie);
  assert.equal((await me(manager.cookie)).status, 401);
  assert.equal(db.prepare('SELECT email FROM users WHERE id = ?').get(managerId).email, 'updated-manager@example.com');

  // Provider outages fail closed without destroying sessions or business records.
  lenog.setUserInfoStatus('new-portal-user', 503);
  forceSync(requester.cookie);
  assert.equal((await me(requester.cookie)).status, 503);
  lenog.setUserInfoStatus('new-portal-user', 0);
  assert.equal((await me(requester.cookie)).status, 200);
  const portalSessions = db.prepare('SELECT data FROM sessions').all().map((row) => JSON.parse(row.data));
  assert.ok(portalSessions.some((session) => session.portal?.token.includes('.')));
  for (const token of lenog.accessTokens()) assert.ok(!JSON.stringify(portalSessions).includes(token));
  assert.ok(!JSON.stringify(requesterProfile).includes('token'));

  // Revoked tokens and expired Portal authorization end the local session.
  lenog.revoke('new-portal-user');forceSync(requester.cookie);
  assert.equal((await me(requester.cookie)).status, 401);
  assert.equal((await request(`/tickets/${ticket.id}/comments`, requester.cookie, 'POST', { body: 'Revoked' })).status, 401);
  const tokenExpired = await signIn({ sub: 'expired-token', email: 'expired-token@example.com' });
  const expiredUserId = (await me(tokenExpired.cookie)).body.user.id;
  forceSync(tokenExpired.cookie, (session) => { session.portal.expiresAt = Date.now() - 1; });
  const expiredMe = await me(tokenExpired.cookie);
  assert.equal(expiredMe.status, 401);
  assert.equal(expiredMe.body.loginUrl, '/api/auth/lenog/login?silent=1');
  const expiredApi = await request(`/tickets/${ticket.id}`, tokenExpired.cookie);
  assert.equal(expiredApi.status, 401);
  assert.equal((await expiredApi.json()).loginUrl, '/api/auth/lenog/login?silent=1');
  // Renew authorization silently with the Portal and retain the same local account.
  const recovered = await get(`${expiredMe.body.loginUrl}&returnTo=%2F%3Fview%3Dmine`, tokenExpired.cookie);
  assert.equal(new URL(recovered.location).searchParams.get('prompt'), 'none');
  const recoveredCallback = await get(`/api/auth/lenog/callback?${lenog.authorize(recovered.location, {
    sub: 'expired-token', email: 'expired-token@example.com',
  })}`, recovered.cookie);
  assert.equal(recoveredCallback.location, '/?view=mine');
  assert.equal((await me(recoveredCallback.cookie)).body.user.id, expiredUserId);

  // Bootstrap the designated owner when the database has no active Admin.
  db.prepare("UPDATE users SET role='user' WHERE role='admin'").run();
  const owner = await signIn({ sub: PROTECTED_PORTAL_IDENTITY.sub, email: 'owner@example.com',
    email_verified: true, name: 'Adam Fabian Evaritus' });
  const ownerUser = (await me(owner.cookie)).body.user;
  assert.equal(ownerUser.role, 'admin');
  assert.notEqual(ownerUser.id, 13, 'Portal identity protection works with different database IDs');
  assert.equal((await request('/users', owner.cookie)).status, 200);
  for (const role of ['user', 'personnel']) {
    assert.equal((await request(`/users/${ownerUser.id}/role`, owner.cookie, 'PATCH', { role })).status, 409);
  }
  assert.equal((await request(`/users/${ownerUser.id}/status`, owner.cookie, 'PATCH', { status: 'rejected' })).status, 409);
  assert.equal((await request(`/users/${ownerUser.id}`, owner.cookie, 'DELETE')).status, 409);
  const impostor = await signIn({ sub: 'unrelated-owner-name', email: 'unrelated-owner@example.com',
    email_verified: true, name: 'Adam Fabian Evaritus', role: 'admin' });
  assert.equal((await me(impostor.cookie)).body.user.role, 'user');
  assert.equal((await request('/users', impostor.cookie)).status, 403);
  const ownerTicketResponse = await request('/tickets', impostor.cookie, 'POST', { ...inquiry, department: 'HR' });
  assert.equal(ownerTicketResponse.status, 201);
  const ownerTicket = (await ownerTicketResponse.json()).ticket;
  for (const action of ['acknowledge', 'start', 'complete']) {
    assert.equal((await request(`/tickets/${ownerTicket.id}/${action}`, owner.cookie, 'POST', {})).status, 200);
  }
  db.prepare("UPDATE users SET role='user',status='rejected',deleted_at=datetime('now') WHERE id=?").run(ownerUser.id);
  const ownerRecovery = await signIn({ sub: PROTECTED_PORTAL_IDENTITY.sub, email: 'owner@example.com', email_verified: true });
  assert.equal((await me(ownerRecovery.cookie)).body.user.role, 'admin');
  assert.deepEqual(db.prepare('SELECT role,status,deleted_at FROM users WHERE id=?').get(ownerUser.id),
    { role: 'admin', status: 'active', deleted_at: null });
  db.prepare("UPDATE users SET role='admin' WHERE id=?").run((await me(admin.cookie)).body.user.id);
  // Tickets and comments remain available after an attempted deletion.
  assert.equal((await request(`/tickets/${ticket.id}`, admin.cookie, 'DELETE')).status, 409);
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM ticket_comments WHERE ticket_id = ?').get(ticket.id).n > 0);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
});

for (const scenario of [
  { runtime: 'production', callback: 'https://ticketing.example/api/auth/lenog/callback' },
  { runtime: 'development', callback: 'https://ticketing.example/api/auth/lenog/callback' },
  { runtime: 'production', callback: '', name: 'production with the default published callback' },
]) {
test(`published callback canonicalizes and provisions an ordinary user in ${scenario.name || scenario.runtime}`, async (t) => {
  const { runtime } = scenario;
  // Published-domain routing behind an HTTPS proxy, with a mock Portal identity.
  // This does not assert that the real Portal module or Replit visibility is fixed.
  const root = mkdtempSync(join(tmpdir(), 'ticketing-published-sso-'));
  for (const file of ['src', 'server.js', 'package.json', 'public']) {
    cpSync(new URL(`../${file}`, import.meta.url), join(root, file), { recursive: true });
  }
  symlinkSync(new URL('../node_modules', import.meta.url).pathname, join(root, 'node_modules'), 'dir');
  const { default: fixtureDb } = await import(pathToFileURL(join(root, 'src/db.js')));
  fixtureDb.close();
  const clientId = 'published-ticketing-test';
  const clientSecret = 'published-test-secret';
  const lenog = await startMockLenog(root, { clientId, clientSecret, publicIssuer: 'https://mock-portal.example/api' });
  const port = await freePort();
  const callback = scenario.callback || PUBLISHED_SSO_CALLBACK;
  const publishedOrigin = new URL(callback).origin;
  // Resolve the mock published provider to its local TLS fixture only in this
  // test process. Runtime validation still sees realistic published OIDC URLs.
  const transport = join(root, 'mock-transport.js');
  writeFileSync(transport, `
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (input, options) => {
      const url = new URL(input);
      if (url.origin === 'https://mock-portal.example') url.host = ${JSON.stringify(new URL(lenog.networkOrigin).host)};
      return originalFetch(url, options);
    };
  `);
  const server = spawn(process.execPath, ['--import', transport, join(root, 'server.js')], {
    env: {
      ...process.env, PORT: String(port), NODE_ENV: runtime, REPLIT_DEPLOYMENT: runtime === 'production' ? '1' : '0',
      DATABASE_BACKEND: 'sqlite', DATABASE_PATH: join(root, 'data/ticketing.db'), SQLITE_STORAGE_MODE: 'durable-single-instance',
      SESSION_SECRET: 'published-test-session-secret', SSO_ISSUER: lenog.issuer,
      SSO_CLIENT_ID: clientId, SSO_CLIENT_SECRET: clientSecret, SSO_REDIRECT_URI: scenario.callback,
      NODE_TLS_REJECT_UNAUTHORIZED: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let publishedErrors = '';
  server.stderr.on('data', (chunk) => { publishedErrors += chunk; });
  t.after(async () => {
    if (server.exitCode === null) { server.kill(); await once(server, 'exit'); }
    await lenog.close();
    rmSync(root, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    server.stdout.once('data', resolve);
    server.once('error', reject);
    server.once('exit', (code) => reject(new Error(`Published test startup exited ${code}`)));
  });
  const request = (path, { host = new URL(callback).host, cookie } = {}) => new Promise((resolve, reject) => {
    // Node fetch replaces Host; use HTTP directly to emulate the real proxy.
    const req = http.get(`http://127.0.0.1:${port}${path}`, {
      headers: { Host: host, 'X-Forwarded-Proto': 'https', ...(cookie ? { Cookie: cookie } : {}) },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers: res.headers })));
      res.on('error', reject);
    });
    req.on('error', reject);
  });
  // An alias/dev-origin request must move to the registered published origin
  // before a state cookie is issued, preventing a lost-cookie callback.
  const alias = await request('/api/auth/lenog/login?returnTo=%2F%3Fview%3Ddashboard', { host: 'old-preview.replit.dev' });
  assert.equal(alias.status, 302);
  assert.equal(alias.headers.get('location'), publishedOrigin + '/api/auth/lenog/login?silent=1&returnTo=%2F%3Fview%3Ddashboard');
  assert.equal(alias.headers.get('set-cookie'), null);
  assert.equal((await request('/api/dashboard')).status, 401);
  const login = await request('/api/auth/lenog/login?returnTo=%2F%3Fview%3Ddashboard');
  const authUrl = login.headers.get('location');
  assert.ok(authUrl?.startsWith(lenog.issuer + '/oidc/auth?'), `${authUrl}: ${publishedErrors}`);
  assert.equal(new URL(authUrl).searchParams.get('redirect_uri'), callback);
  assert.equal(new URL(authUrl).searchParams.get('prompt'), 'none');
  assert.match(login.headers.get('set-cookie'), /; Secure/);
  const pendingCookie = login.headers.get('set-cookie').split(';')[0];
  const query = lenog.authorize(authUrl, {
    sub: 'ordinary-portal-user', email: 'ordinary@example.com', name: 'Ordinary User',
  });
  const completed = await request(`/api/auth/lenog/callback?${query}`, { cookie: pendingCookie });
  assert.equal(completed.status, 302);
  assert.equal(completed.headers.get('location'), '/?view=dashboard');
  const cookie = completed.headers.get('set-cookie').split(';')[0];
  const user = await (await request('/api/auth/me', { cookie })).json();
  assert.equal(user.user.role, 'user');
  const dashboard = await request('/api/dashboard', { cookie });
  assert.equal(dashboard.status, 200);
  assert.equal((await dashboard.json()).scope, 'mine');
  assert.equal((await request('/api/users', { cookie })).status, 403);
  const landing = await request('/?view=dashboard', { cookie });
  assert.equal(landing.status, 200);
  assert.match(await landing.text(), /LENOG Ticketing System/);
});
}
