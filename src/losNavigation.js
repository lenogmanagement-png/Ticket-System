// LOS handover contract: catalogs use UserInfo; browser links use checked Portal pages.
export class NavigationError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export const systemId = id => Number.isInteger(id) && id > 0 && id <= 2147483647;
const loopback = url => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
function secureUrl(value, allowLocalHttp = process.env.NODE_ENV === 'test') {
  if (typeof value !== 'string' || /[\u0000-\u0020\u007f]/.test(value)) throw new Error('Unsafe URL');
  const url = new URL(value);
  if (url.username || url.password || url.hash || (url.protocol !== 'https:' && !(allowLocalHttp && url.protocol === 'http:' && loopback(url)))) throw new Error('Unsafe URL');
  return url;
}
export function centralUrls(portalUrl = process.env.LOS_PORTAL_URL, allowLocalHttp) {
  try {
    const root = secureUrl(portalUrl, allowLocalHttp);
    if (root.pathname !== '/' || root.search) throw new Error('Expected Portal root');
    return { selectorUrl: new URL('/switch-system', root).href, checkedUrl: id => {
      if (!systemId(id)) throw new NavigationError(400, 'Invalid system selection.');
      return new URL(`/switch-system/${id}`, root).href;
    } };
  } catch (error) {
    if (error instanceof NavigationError) throw error;
    throw new NavigationError(503, 'System switching needs a verified LOS Portal URL. Contact your LOS administrator.');
  }
}
export function validateCatalog(profile, subject, { allowLocalHttp } = {}) {
  if (profile?.sub !== subject) throw new NavigationError(401, 'LOS could not verify your navigation identity. Use the central selector.');
  if (!Object.hasOwn(profile, 'authorized_systems') || !Object.hasOwn(profile, 'current_system_id')) {
    throw new NavigationError(409, 'This LOS session has no system catalog. Use the central selector.');
  }
  if (!systemId(profile.current_system_id) || !Array.isArray(profile.authorized_systems) || profile.authorized_systems.length > 500) {
    throw new NavigationError(503, 'LOS returned an invalid system catalog. Use the central selector.');
  }
  const seen = new Set();
  const systems = profile.authorized_systems.map(row => {
    try {
      if (!systemId(row?.id) || seen.has(row.id) || typeof row.name !== 'string' || !row.name.trim() || row.name.length > 200) throw new Error('Invalid entry');
      secureUrl(row.launchUrl, allowLocalHttp); // Validate only; never navigate directly to this cached address.
      seen.add(row.id);
      return { id: row.id, name: row.name.trim() };
    } catch { throw new NavigationError(503, 'LOS returned an invalid system catalog. Use the central selector.'); }
  });
  return { systems, current_system_id: profile.current_system_id };
}
export async function authorizedSystems(portal, {
  issuer = process.env.SSO_ISSUER, portalUrl = process.env.LOS_PORTAL_URL,
  profileLoader, allowLocalHttp,
} = {}) {
  const urls = centralUrls(portalUrl, allowLocalHttp);
  if (!portal) throw new NavigationError(403, 'A native system list requires a LOS session. Use the central selector.');
  if (!portal.sub || portal.issuer !== issuer || !Number.isFinite(portal.expiresAt) || Date.now() >= portal.expiresAt) {
    throw new NavigationError(401, 'Your LOS catalog session has expired. Use the central selector.');
  }
  let profile;
  try { profile = await profileLoader(portal); }
  catch { throw new NavigationError(503, 'LOS could not load your systems. Use the central selector.'); }
  const catalog = validateCatalog(profile, portal.sub, { allowLocalHttp });
  return { authorized_systems: catalog.systems.map(row => ({ ...row, href: urls.checkedUrl(row.id) })),
    current_system_id: catalog.current_system_id, selectorUrl: urls.selectorUrl, expiresAt: portal.expiresAt };
}
