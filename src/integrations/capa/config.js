import { isIP } from 'node:net';

// These are preparation gates, not evidence of approval. No credential provider
// is wired into the running application, so environment settings cannot enable it.
export function capaConfiguration(env = process.env) {
  const blocked = { ready: false };
  if (env.NODE_ENV !== 'development' || ![undefined, '', '0', 'false'].includes(env.REPLIT_DEPLOYMENT)
      || env.LENOG_CAPA_ENABLED !== 'true'
      || env.LENOG_CAPA_DEVELOPMENT_VERIFIED !== 'true'
      || env.LENOG_CAPA_AUTHORIZATION_VERIFIED !== 'true'
      || env.LENOG_CAPA_ACTIVATION_APPROVED !== 'true'
      || env.LENOG_CAPA_AUTH_MODE !== 'delegated_user'
      || !['false', undefined].includes(env.LENOG_CAPA_PERSISTENT_CACHE_ENABLED)) return blocked;
  try {
    const base = new URL(env.LENOG_OPS_CAPA_BASE_URL);
    const origin = new URL(env.LENOG_OPS_CAPA_APPROVED_ORIGIN);
    const issuer = new URL(env.LENOG_CAPA_OIDC_ISSUER);
    const callback = new URL(env.LENOG_CAPA_REDIRECT_URI);
    for (const url of [base, origin, issuer, callback]) {
      if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.search
          || url.port || isIP(url.hostname.replace(/^\[|\]$/g, ''))
          || /(^|\.)(localhost|local|internal|invalid)$/.test(url.hostname)
          || !url.hostname.includes('.')) return blocked;
    }
    if (origin.pathname !== '/' || base.origin !== origin.origin
        || !['/api/integrations/capa/v1', '/api/integrations/capa/v1/'].includes(base.pathname)) return blocked;
    const names = ['LENOG_CAPA_CLIENT_ID', 'LENOG_CAPA_RESOURCE_AUDIENCE', 'LENOG_CAPA_READ_SCOPE',
      'LENOG_CAPA_CLIENT_AUTH_METHOD', 'LENOG_CAPA_CREDENTIAL_REFERENCE'];
    if (names.some(key => typeof env[key] !== 'string' || !env[key].trim() || /\s/.test(env[key]))) return blocked;
    if (/\s/.test(env.LENOG_CAPA_READ_SCOPE)) return blocked;
    const timeoutMs = Number(env.LENOG_CAPA_TIMEOUT_MS ?? 10000);
    const maxRetries = Number(env.LENOG_CAPA_MAX_RETRIES ?? 2);
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 10000
        || !Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 2) return blocked;
    return { ready: true, baseUrl: `${base.origin}/api/integrations/capa/v1`, issuer: env.LENOG_CAPA_OIDC_ISSUER,
      clientId: env.LENOG_CAPA_CLIENT_ID, audience: env.LENOG_CAPA_RESOURCE_AUDIENCE,
      scope: env.LENOG_CAPA_READ_SCOPE, timeoutMs, maxRetries };
  } catch { return blocked; }
}
