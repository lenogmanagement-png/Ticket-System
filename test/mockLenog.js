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
export async function startMockLenog(root, { clientId, clientSecret, publicIssuer, navigation = false, tokenLifetime = 600, refreshTokens = false }) {
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', join(root, 'tls.key'), '-out', join(root, 'tls.crt'), '-days', '1', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
  ], { stdio: 'ignore' });
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test', alg: 'ES256', use: 'sig' };
  const codes = new Map();
  const profiles = new Map();
  const tokenScopes = new Map(),refreshGrants=new Map();
  let refreshStatus=null,refreshError=null,refreshDelay=0,userInfoDelay=0;
  let currentSystemId = 6, catalogEnabled = true;
  const userInfoStatuses = new Map();
  const userInfoBodies = new Map();
  const browserIdentities = new Map();
  const systemLists = new Map();
  let registryStatus = null;
  const navigationEvents = [];
  let authorizationError = null;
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
          scopes_supported: ['openid', 'email', 'profile', ...(navigation ? ['los:systems'] : [])],
          grant_types_supported:['authorization_code',...(refreshTokens?['refresh_token']:[])],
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
        navigationEvents.push({ kind: 'authorize', prompt: authorization.searchParams.get('prompt') });
        callback.search = authorizationError
          ? new URLSearchParams({ error: authorizationError, state: authorization.searchParams.get('state'), iss: issuer }).toString()
          : authorize(authorization.href, identity);
        res.writeHead(302, { Location: callback.href });
        return res.end();
      }
      if (req.url === '/api/oidc/userinfo') {
        if(userInfoDelay)await new Promise(resolve=>setTimeout(resolve,userInfoDelay));
        const accessToken = (req.headers.authorization || '').replace(/^Bearer /, '');
        const profile = profiles.get(accessToken);
        navigationEvents.push({ kind: 'userinfo', bearer: Boolean(req.headers.authorization), hasCookie: Boolean(req.headers.cookie) });
        const forcedStatus = userInfoStatuses.get(profile?.sub) || (navigation ? registryStatus : null);
        if (forcedStatus) return json(forcedStatus, { error: 'portal_status' });
        if (!profile) return json(401, { error: 'invalid_token' });
        if (userInfoBodies.has(profile.sub)) return json(200, userInfoBodies.get(profile.sub));
        const systems = systemLists.get(profile.sub) || [];
        if (navigation && systems.length && !systems.some(row => row.id === currentSystemId && row.hasAccess === true)) return json(401, { error: 'invalid_token' });
        const catalog = navigation && catalogEnabled && tokenScopes.get(accessToken)?.includes('los:systems') ? {
          current_system_id: currentSystemId,
          authorized_systems: systems.filter(row => {
            try { const url = new URL(row.launchUrl); return row.hasAccess === true && url.protocol === 'https:' && !url.username && !url.password; } catch { return false; }
          }).map(({ id, name, launchUrl }) => ({ id, name, launchUrl })),
        } : {};
        return json(200, { ...profile, ...catalog });
      }
      if (req.url === '/switch-system' || req.url.startsWith('/switch-system/')) {
        const key = (req.headers.cookie || '').split(';').map(part => part.trim()).find(part => part.startsWith('mock-identity='))?.slice('mock-identity='.length);
        const identity = browserIdentities.get(key);
        navigationEvents.push({ kind: 'switch', hasBrowserSession: Boolean(identity), hasBearer: Boolean(req.headers.authorization) });
        if (!identity) return json(401, { error: 'LOS session expired' });
        const id = Number(req.url.split('/')[2]);
        const systems = systemLists.get(identity.sub) || [];
        const target = systems.find(row => row.id === id && row.hasAccess === true);
        if (req.url !== '/switch-system' && !target) return json(403, { error: 'Selected system is not authorized' });
        if (target && !target.launchUrl.startsWith('https://')) return json(403, { error: 'Unsafe target' });
        res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
        return res.end(target ? `<script>location.replace(${JSON.stringify(target.launchUrl).replace(/</g, '\\u003c')})</script>` : '<h1>Switch System</h1>');
      }
      if (req.url === '/api/account/systems') {
        navigationEvents.push({ kind: 'registry', url: req.url, bearer: Boolean(req.headers.authorization?.startsWith('Bearer ')), hasCookie: Boolean(req.headers.cookie) });
        if (registryStatus) return json(registryStatus, { error: 'registry unavailable' });
        const profile = profiles.get((req.headers.authorization || '').replace(/^Bearer /, ''));
        return profile ? json(200, systemLists.get(profile.sub) || []) : json(401, { error: 'invalid_token' });
      }
      if (req.url.startsWith('/mock-modules/')) {
        const id = req.url.split('/')[2];
        const key = (req.headers.cookie || '').split(';').map(part => part.trim()).find(part => part.startsWith('mock-identity='))?.slice('mock-identity='.length);
        const identity = browserIdentities.get(key);
        navigationEvents.push({ kind: 'module', id, hasBrowserSession: Boolean(identity), hasBearer: Boolean(req.headers.authorization) });
        const module = identity && (systemLists.get(identity.sub) || []).find(system => String(system.id) === id && system.hasAccess === true);
        if (!identity) return json(401, { error: 'LOS session expired' });
        if (!module) return json(403, { error: 'module_access_denied' });
        const escape = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(`<!doctype html><html><title>${escape(module.name)}</title><h1>${escape(module.name)}</h1><p>Existing LOS session reused.</p></html>`);
      }
      if (req.url === '/app') { navigationEvents.push({ kind: 'home' }); return json(200, { page: 'Your Systems' }); }
      if (req.url === '/api/oidc/token' && req.method === 'POST') {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const form = new URLSearchParams(raw);
        const basic = Buffer.from((req.headers.authorization || '').replace(/^Basic /, ''), 'base64').toString();
        // client_secret_basic or client_secret_post, as Lenog allows.
        const [id, secret] = req.headers.authorization
          ? basic.split(':').map(decodeURIComponent)
          : [form.get('client_id'), form.get('client_secret')];
        if(form.get('grant_type')==='refresh_token'){
          navigationEvents.push({kind:'refresh'});
          if(id!==clientId||secret!==clientSecret)return json(401,{error:'invalid_client'});
          if(refreshDelay)await new Promise(resolve=>setTimeout(resolve,refreshDelay));
          if(refreshStatus)return json(refreshStatus,{error:refreshError||(refreshStatus>=500?'temporarily_unavailable':'invalid_grant')});
          const key=form.get('refresh_token'),grant=refreshGrants.get(key);refreshGrants.delete(key);
          if(!grant)return json(400,{error:'invalid_grant'});
          const access=randomUUID(),refresh=randomUUID();profiles.set(access,grant.profile);tokenScopes.set(access,grant.scope);refreshGrants.set(refresh,grant);
          return json(200,{access_token:access,refresh_token:refresh,token_type:'Bearer',expires_in:tokenLifetime,id_token:idToken(grant.claims)});
        }
        const grant = codes.get(form.get('code'));
        codes.delete(form.get('code')); // single-use
        const challenge = b64url(createHash('sha256').update(form.get('code_verifier') || '').digest());
        if (id !== clientId || secret !== clientSecret) return json(401, { error: 'invalid_client' });
        if (!grant || grant.challenge !== challenge || grant.redirectUri !== form.get('redirect_uri')) {
          return json(400, { error: 'invalid_grant' });
        }
        const accessToken = randomUUID();
        profiles.set(accessToken, grant.profile || grant.claims);
        tokenScopes.set(accessToken, grant.scope);
        const refreshToken=refreshTokens?randomUUID():null;if(refreshToken)refreshGrants.set(refreshToken,{profile:grant.profile||grant.claims,scope:grant.scope,claims:grant.claims});
        return json(200, {
          access_token: accessToken,
          ...(refreshToken?{refresh_token:refreshToken}:{}),
          token_type: 'Bearer',
          expires_in: tokenLifetime,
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
    assert.equal(p.get('scope'), navigation ? 'openid email profile los:systems' : 'openid email profile');
    assert.ok(p.get('state') && p.get('nonce'));
    const code = randomUUID();
    const { userinfo, ...tokenClaims } = claims;
    codes.set(code, { scope: p.get('scope'), claims: { email_verified: true, ...tokenClaims }, profile: userinfo, nonce: p.get('nonce'), challenge: p.get('code_challenge'), redirectUri: p.get('redirect_uri') });
    return new URLSearchParams({ code, state: p.get('state'), iss: issuer }).toString();
  };

  return {
    issuer, networkOrigin, authorize,
    setRefreshStatus(status){refreshStatus=status;},
    setRefreshError(error){refreshError=error;},
    setRefreshDelay(ms){refreshDelay=ms;},
    setUserInfoDelay(ms){userInfoDelay=ms;},
    setAuthorizationError(error) { authorizationError = error; },
    setUserInfoBody(sub, body) { body === undefined ? userInfoBodies.delete(sub) : userInfoBodies.set(sub, body); },
    setCatalogEnabled(enabled) { catalogEnabled = enabled; },
    setCurrentSystemId(id) { currentSystemId = id; },
    setSystems(sub, systems) { systemLists.set(sub, systems); },
    setRegistryStatus(status) { registryStatus = status; },
    navigationEvents() { return navigationEvents; },
    browserIdentity(claims) {
      const key = randomUUID();
      browserIdentities.set(key, claims);
      return key;
    },
    updateProfile(sub, changes) {
      for (const [token, profile] of profiles) if (profile.sub === sub) profiles.set(token, { ...profile, ...changes });
    },
    revoke(sub) { for (const [token, profile] of profiles) if (profile.sub === sub) profiles.delete(token);for(const[token,grant]of refreshGrants)if(grant.profile.sub===sub)refreshGrants.delete(token); },
    setUserInfoStatus(sub, status) { status ? userInfoStatuses.set(sub, status) : userInfoStatuses.delete(sub); },
    accessTokens() { return [...profiles.keys()]; },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

