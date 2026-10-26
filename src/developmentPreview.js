import { resolve } from 'node:path';
import { publishedRuntime, PUBLISHED_SSO_CALLBACK } from './ssoDeployment.js';
import { targetId } from './launchTarget.js';

// This configuration is used only by the editor workflow, never by publishing.
export function developmentPreviewConfig(source, root) {
  if (publishedRuntime(source)) throw new Error('The development launcher cannot run in a published/production runtime.');
  const capaSimulator = source.DEV_CAPA_SIMULATOR === '1';
  if (capaSimulator && ![undefined, '', '0', 'false'].includes(source.REPLIT_DEPLOYMENT)) throw new Error('CAPA simulation cannot run in a deployment.');
  const suppliedOrigin = source.DEV_APP_ORIGIN || (source.REPLIT_DEV_DOMAIN ? `https://${source.REPLIT_DEV_DOMAIN}` : 'http://localhost:5000');
  const origin = new URL(suppliedOrigin);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
  if ((origin.protocol !== 'https:' && !(loopback && origin.protocol === 'http:'))
      || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash
      || origin.origin === new URL(PUBLISHED_SSO_CALLBACK).origin) {
    throw new Error('DEV_APP_ORIGIN must be a dedicated HTTPS development origin (or local loopback), never the published Ticketing origin.');
  }
  const callback = `${origin.origin}/api/auth/lenog/callback`;
  const issues = [];
  for (const key of ['DEV_SSO_ISSUER', 'DEV_SSO_CLIENT_ID', 'DEV_SSO_CLIENT_SECRET']) {
    if (!source[key]) issues.push(`Set ${key} from the separate LOS development registration.`);
  }
  if (source.DEV_SSO_CLIENT_ID && source.DEV_SSO_CLIENT_ID === source.SSO_CLIENT_ID) issues.push('Use a separate development OIDC client ID; the production client cannot be reused.');
  if (source.DEV_SSO_CLIENT_SECRET && source.DEV_SSO_CLIENT_SECRET === source.SSO_CLIENT_SECRET) issues.push('Use the development client secret, not the production client secret.');
  let issuer;
  if (source.DEV_SSO_ISSUER) {
    try {
      const url = new URL(source.DEV_SSO_ISSUER);
      if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error();
      issuer = url.href.replace(/\/$/, '');
      if (issuer !== source.DEV_SSO_ISSUER) issues.push('DEV_SSO_ISSUER must match the discovery issuer exactly, without a trailing slash.');
    } catch { issues.push('DEV_SSO_ISSUER must be an exact HTTPS OIDC issuer URL.'); }
  }
  // Do not inherit a production connection, identity, session key, backup target,
  // or TLS override. All persistent development files live in one ignored directory.
  const environment = Object.fromEntries(Object.entries(source).filter(([key]) =>
    !/^(?:CAPA_|DATABASE_|LENOG_|LOS_|SSO_|SESSION_|SQLITE_|PG|AWS_|BACKUP_|RESTORE_|DEV_|TICKETING_DEV_|NODE_OPTIONS$|NODE_TLS_REJECT_UNAUTHORIZED$)/.test(key)));
  Object.assign(environment, {
    NODE_ENV: 'development', REPLIT_DEPLOYMENT: '0', PORT: loopback && origin.port ? origin.port : '5000',
    DATABASE_BACKEND: 'sqlite', DATABASE_PATH: resolve(root, 'data/development/ticketing.db'),
    TICKETING_DEV_PREVIEW: '1', TICKETING_DEV_ORIGIN: origin.origin,
    TICKETING_DEV_ISSUES: JSON.stringify(issues),
  });
  if (source.DEV_CAPA_V2 === '1') { environment.TICKETING_DEV_CAPA_V2 = '1'; environment.TICKETING_DEV_CAPA_PAGINATION = '1'; }
  if (capaSimulator) environment.TICKETING_DEV_CAPA_SIMULATOR = '1';
  if (source.DEV_CAPA_NATIVE === '1') environment.TICKETING_DEV_CAPA_NATIVE = '1';
  if (source.DEV_CAPA_POSTGRES === '1') {
    if (source.DEV_CAPA_NATIVE !== '1' || capaSimulator || !source.DATABASE_URL
        || (source.LENOG_DATABASE_URL && source.LENOG_DATABASE_URL !== source.DATABASE_URL)
        || !source.REPL_ID || !source.REPLIT_DEV_DOMAIN?.endsWith('.replit.dev')
        || source.REPLIT_HELIUM_ENABLED !== 'true' || new URL(source.DATABASE_URL).hostname !== 'helium') {
      throw new Error('CAPA requires the Replit Editor managed Development database without a conflicting override.');
    }
    environment.TICKETING_DEV_CAPA_DATABASE_URL = source.DATABASE_URL;
    environment.CAPA_DEV_POSTGRES_TARGET_ID = targetId(source.DATABASE_URL);
  }
  if (!issues.length) Object.assign(environment, {
    SSO_ISSUER: issuer, SSO_CLIENT_ID: source.DEV_SSO_CLIENT_ID,
    SSO_CLIENT_SECRET: source.DEV_SSO_CLIENT_SECRET, SSO_REDIRECT_URI: callback,
    LOS_PORTAL_URL: new URL(issuer).origin,
  });
  return { environment, origin: origin.origin, callback, issuer, configured: issues.length === 0, issues };
}
