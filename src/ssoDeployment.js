import { isIP } from 'node:net';

export const publishedRuntime = (env = process.env) =>
  env.REPLIT_DEPLOYMENT === '1' || env.REPLIT_DEPLOYMENT === 'true' || env.NODE_ENV === 'production';

// Published SSO must use an application domain, never an editor, preview, or
// loopback URL. Custom deployment domains are allowed as well as replit.app.
export function deploymentUrl(value) {
  const url = new URL(value);
  const host = url.hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  const blocked = ['replit.dev', 'repl.co', 'replit.com', 'localhost', 'local'];
  if (url.protocol !== 'https:' || url.username || url.password || url.port
      || !host.includes('.') || isIP(host)
      || blocked.some((domain) => host === domain || host.endsWith(`.${domain}`))) {
    throw new Error('Use the HTTPS published application domain, not a Replit editor, development, or private-network URL.');
  }
  return url;
}

export function ssoRedirectUri(req, env = process.env) {
  const production = publishedRuntime(env);
  if (production && !env.SSO_REDIRECT_URI) {
    throw new Error('SSO_REDIRECT_URI must be set to the registered published callback URL.');
  }
  const value = env.SSO_REDIRECT_URI || `${req.protocol}://${req.get('host')}/api/auth/lenog/callback`;
  const url = production ? deploymentUrl(value) : new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
      || url.pathname !== '/api/auth/lenog/callback' || url.search || url.hash) {
    throw new Error('SSO_REDIRECT_URI must be an exact /api/auth/lenog/callback URL without query parameters.');
  }
  return url.href;
}
