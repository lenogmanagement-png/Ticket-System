import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import https from 'node:https';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';

const b64url = (buf) => Buffer.from(buf).toString('base64url');

export const freePort = async () => {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
};

// A minimal OpenID Connect provider standing in for Lenog: discovery, JWKS, and a
// token endpoint that checks client auth + PKCE and issues ES256 ID tokens.
export async function startMockLenog(root, { clientId, clientSecret, publicIssuer }) {
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', join(root, 'tls.key'), '-out', join(root, 'tls.crt'), '-days', '1', '-subj', '/CN=127.0.0.1',
  ], { stdio: 'ignore' });
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test', alg: 'ES256', use: 'sig' };
  const codes = new Map();
  const profiles = new Map();
  const userInfoStatuses = new Map();
  const browserIdentities = new Map();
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
      if (req.url.startsWith('/api/oidc/auth?')) {
        const key = (req.headers.cookie || '').split(';').map(part => part.trim()).find(part => part.startsWith('mock-identity='))?.slice('mock-identity='.length);
        const identity = browserIdentities.get(key);
        if (!identity) return json(401, { error: 'No isolated browser identity selected' });
        const authorization = new URL(req.url, networkOrigin);
        const callback = new URL(authorization.searchParams.get('redirect_uri'));
        callback.search = authorize(authorization.href, identity);
        res.writeHead(302, { Location: callback.href });
        return res.end();
      }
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
    browserIdentity(claims) {
      const key = randomUUID();
      browserIdentities.set(key, claims);
      return key;
    },
    updateProfile(sub, changes) {
      for (const [token, profile] of profiles) if (profile.sub === sub) profiles.set(token, { ...profile, ...changes });
    },
    revoke(sub) { for (const [token, profile] of profiles) if (profile.sub === sub) profiles.delete(token); },
    setUserInfoStatus(sub, status) { status ? userInfoStatuses.set(sub, status) : userInfoStatuses.delete(sub); },
    accessTokens() { return [...profiles.keys()]; },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

