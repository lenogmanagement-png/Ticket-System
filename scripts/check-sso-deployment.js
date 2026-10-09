import { pathToFileURL } from 'node:url';
import { deploymentUrl } from '../src/ssoDeployment.js';

// No credentials or bypass tokens are sent. This checks the hosting boundary,
// not whether a real Portal user can complete Clerk sign-in.
export async function checkDeployment(value, { issuer = process.env.SSO_ISSUER, fetchImpl = fetch } = {}) {
  const target = deploymentUrl(value);
  if (target.search || target.hash || !['/', '/api/auth/lenog/login'].includes(target.pathname)) {
    throw new Error('Provide the published app origin or its /api/auth/lenog/login module URL.');
  }
  const origin = target.origin;
  const request = (url) => fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(15000) });
  const checked = async (path, status) => {
    const response = await request(origin + path);
    const location = response.headers.get('location');
    if (location) {
      const redirect = new URL(location, origin);
      const replitLogin = redirect.hostname === 'replit.com' || redirect.hostname.endsWith('.replit.com')
        || redirect.pathname.includes('__replshield') || redirect.pathname.includes('deployment-login');
      throw new Error(`${path}: ${replitLogin ? 'Replit hosting requires sign-in before the app is reached' : 'unexpected hosting redirect'} (HTTP ${response.status}). Check Publishing access and the module URL.`);
    }
    if (response.status !== status || !response.headers.get('content-type')?.includes('application/json')) {
      throw new Error(`${path}: expected application JSON with HTTP ${status}, received HTTP ${response.status}. Check deployment visibility and logs.`);
    }
    return response.json();
  };
  const health = await checked('/healthz', 200);
  if (health.status !== 'ok') throw new Error('The published URL is not serving Ticketing health checks.');
  for (const path of ['/api/auth/me', '/api/tickets', '/api/users', '/api/dashboard']) await checked(path, 401);
  if (!issuer) throw new Error('Set SSO_ISSUER to the published LENOG OIDC issuer for this diagnostic.');
  const provider = deploymentUrl(issuer);
  const discovery = await request(provider.href.replace(/\/$/, '') + '/.well-known/openid-configuration');
  if (discovery.status !== 200) throw new Error(`LENOG discovery returned HTTP ${discovery.status}.`);
  const metadata = await discovery.json();
  if (metadata.issuer !== issuer) throw new Error('LENOG discovery issuer does not match SSO_ISSUER.');
  deploymentUrl(metadata.authorization_endpoint);
  const login = await request(origin + '/api/auth/lenog/login?silent=1&returnTo=%2F%3Fview%3Ddashboard');
  const location = login.headers.get('location');
  if (login.status !== 302 || !location) throw new Error('Ticketing SSO did not start with HTTP 302.');
  const authorize = new URL(location, origin);
  const endpoint = new URL(metadata.authorization_endpoint);
  if (authorize.origin !== endpoint.origin || authorize.pathname !== endpoint.pathname) {
    throw new Error('Ticketing login did not redirect directly to the configured LENOG authorize endpoint. Check the canonical callback and hosting gate.');
  }
  const params = authorize.searchParams;
  if (params.get('redirect_uri') !== origin + '/api/auth/lenog/callback') {
    throw new Error('OIDC callback is not on this published app origin. Set SSO_REDIRECT_URI and update the Portal callback allowlist.');
  }
  if (params.get('prompt') !== 'none' || params.get('response_type') !== 'code'
      || params.get('code_challenge_method') !== 'S256'
      || !['state', 'nonce', 'code_challenge', 'client_id'].every((key) => params.get(key))) {
    throw new Error('SSO authorization is missing silent login or identity-validation parameters.');
  }
  const cookie = login.headers.get('set-cookie') || '';
  if (!/HttpOnly/i.test(cookie) || !/;\s*Secure/i.test(cookie) || !/SameSite=Lax/i.test(cookie)) {
    throw new Error('The published login did not issue the expected secure SSO state cookie.');
  }
  return {
    origin, callback: origin + '/api/auth/lenog/callback',
    hosting: 'Application reached without Replit authentication',
    api: 'Anonymous users denied', oidc: 'Silent authorization starts on the published origin',
    verification: 'Real normal-user Portal → module → dashboard workflow still required',
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (!process.argv[2]) throw new Error('Usage: npm run check:deployment -- https://<published-ticketing-host>');
    console.log(JSON.stringify(await checkDeployment(process.argv[2]), null, 2));
  } catch (error) {
    console.error(`Deployment check failed: ${error.message}`);
    process.exitCode = 1;
  }
}
