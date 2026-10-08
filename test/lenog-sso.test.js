import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import https from 'node:https';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import bcrypt from 'bcryptjs';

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
async function startMockLenog(root, { clientId, clientSecret }) {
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
  const issuer = `https://127.0.0.1:${port}/api`;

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
    issuer, authorize,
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
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;

  const server = spawn(process.execPath, [join(root, 'server.js')], {
    env: {
      ...process.env,
      PORT: String(port),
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

  // An absent portal session shows one retry screen rather than redirecting forever.
  const noSession = await get('/api/auth/lenog/login?silent=1');
  const params = new URL(noSession.location).searchParams;
  const denied = await get(`/api/auth/lenog/callback?${new URLSearchParams({
    error: 'login_required', state: params.get('state'), iss: lenog.issuer,
  })}`, noSession.cookie);
  assert.equal(denied.location, '/?sso_error=portal_login_required');
  assert.equal((await get(denied.location, denied.cookie)).status, 200);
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
  const unverified = await signIn({ sub: 'unverified-admin', email: 'boss@example.com', email_verified: false });
  assert.equal(unverified.location, '/?sso_error=unverified_email');
  assert.deepEqual(identities(adminId), []);
  const admin = await signIn({ sub: 'sub-admin', email: 'boss@example.com', name: 'Boss' });
  assert.equal((await me(admin.cookie)).body.user.role, 'admin');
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

  // Tampered state is refused.
  const start = await get('/api/auth/lenog/login');
  const query = new URLSearchParams(lenog.authorize(start.location, { sub: 'sub-x', email: 'x@example.com' }));
  query.set('state', 'forged');
  const forged = await get(`/api/auth/lenog/callback?${query}`, start.cookie);
  assert.equal(forged.location, '/?sso_error=failed');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE email = 'x@example.com'").get().n, 0);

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
  forceSync(tokenExpired.cookie, (session) => { session.portal.expiresAt = Date.now() - 1; });
  assert.equal((await me(tokenExpired.cookie)).status, 401);
  // Normal explicit ticket deletion cascades the added comment rows.
  assert.equal((await request(`/tickets/${ticket.id}`, admin.cookie, 'DELETE')).status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ticket_comments WHERE ticket_id = ?').get(ticket.id).n, 0);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
});
