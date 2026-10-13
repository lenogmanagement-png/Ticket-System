// Read-only integration evidence. This is not a browser SSO/publication certification.
import { createHash } from 'node:crypto';
import { deploymentUrl } from './ssoDeployment.js';
import { validateCatalog } from './losNavigation.js';

async function probe(url, request, headers = {}, captureText = false) {
  try {
    const response = await request(url, { method: 'GET', headers: { Accept: 'application/json', ...headers },
      redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(5000) });
    let body, text;
    const contentType = response.headers.get('content-type') || '';
    if (response.ok && (captureText || contentType.includes('application/json'))) {
      const reader = response.body.getReader(), decoder = new TextDecoder();
      let bytes = 0, value = '';
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > 1024 * 1024) { await reader.cancel(); throw new Error('Response too large'); }
        value += decoder.decode(chunk.value, { stream: true });
      }
      value += decoder.decode();
      if (captureText) text = value;
      if (contentType.includes('application/json')) { try { body = JSON.parse(value); } catch { /* Invalid response is unverified. */ } }
    }
    return { status: response.status, clerkAuthStatus: response.headers.get('x-clerk-auth-status') || undefined, contentType, body, text };
  } catch { return { status: null }; }
}
export async function checkLOSIntegration({ issuer, ticketingOrigin, registryPath = '/api/navigation/systems',
  accessToken, workspaceSourceSha256, localGuideText,
  guidePath = '/docs/switch-system-integration.md', selectorPath = '/switch-system', request = fetch } = {}) {
  const source = deploymentUrl(issuer), ticketing = deploymentUrl(ticketingOrigin);
  if (!registryPath.startsWith('/api/') || registryPath.includes('?') || registryPath.includes('#')) throw new Error('Invalid registry path.');
  const registry = new URL(registryPath, source);
  if (registry.origin !== source.origin) throw new Error('Registry must belong to the issuer.');
  for (const path of [guidePath, selectorPath]) {
    if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || path.includes('?') || path.includes('#')
        || new URL(path, source).origin !== source.origin) throw new Error('Invalid Portal evidence path.');
  }
  const discoveryUrl = new URL(source.href.replace(/\/$/, '') + '/.well-known/openid-configuration');
  const [discovery, directory, navigation, version, portalPage, guide, selector] = await Promise.all([
    probe(discoveryUrl, request), probe(registry, request),
    probe(new URL('/api/navigation/systems', ticketing), request),
    probe(new URL('/versionz', ticketing), request),
    probe(new URL('/', source), request, {}, true),
    probe(new URL(guidePath, source), request, {}, true),
    probe(new URL(selectorPath, source), request, {}, true),
  ]);
  const markdown = text => typeof text === 'string' && !/^\s*</.test(text)
    && /(?:^|\n)#{1,6}\s/.test(text) && /switch[- ]system/i.test(text);
  const sameShell = result => Boolean(portalPage.text && result.text === portalPage.text);
  let routeMarkerObserved = false;
  const assetMatch = portalPage.text?.match(/<script[^>]+src=["']([^"']+\.js)["']/i);
  if (assetMatch) {
    const asset = new URL(assetMatch[1], source);
    if (asset.origin === source.origin && asset.pathname.startsWith('/assets/')) {
      const bundle = await probe(asset, request, {}, true);
      routeMarkerObserved = Boolean(bundle.text?.includes('/switch-system'));
    }
  }
  const centralNavigation = {
    guide: { localAvailable: markdown(localGuideText), publicUrl: new URL(guidePath, source).href,
      publicStatus: guide.status, publicMarkdownAvailable: markdown(guide.text),
      publicResponseIsPortalShell: sameShell(guide) },
    selector: { probedUrl: new URL(selectorPath, source).href, status: selector.status,
      responseIsPortalShell: sameShell(selector), routeMarkerObservedInPublicBundle: routeMarkerObserved,
      authenticatedRouteContractVerified: false },
    losUserInfoCatalog: { status: 'not-tested', schemaVerified: false },
  };
  if (markdown(localGuideText)) centralNavigation.guide.localSha256 = createHash('sha256').update(localGuideText).digest('hex');
  const metadata = discovery.body;
  const issuerVerified = discovery.status === 200 && metadata?.issuer === source.href;
  const endpoints = {};
  if (issuerVerified) {
    for (const key of ['authorization_endpoint', 'token_endpoint', 'userinfo_endpoint', 'jwks_uri']) {
      try { endpoints[key] = deploymentUrl(metadata[key]).href; } catch { endpoints[key] = null; }
    }
  }
  const findings = [];
  if (!centralNavigation.guide.localAvailable && !centralNavigation.guide.publicMarkdownAvailable) findings.push('The central Switch System integration guide is unavailable; the public guide path is not verified Markdown.');
  if (sameShell(selector)) findings.push('The selector path returns the Portal SPA shell; HTTP 200 alone does not verify an authenticated Switch System route.');
  findings.push('The documented central routes and UserInfo catalog still require authorized live verification.');
  if (!metadata?.scopes_supported?.includes('los:systems')) findings.push('Discovery does not advertise los:systems; the new Portal backend is not verified deployed.');
  if (!issuerVerified) findings.push('OIDC issuer/discovery identity is not verified.');
  if (!metadata?.grant_types_supported?.includes('authorization_code') || !metadata?.code_challenge_methods_supported?.includes('S256')) {
    findings.push('Authorization-code/PKCE support is not verified.');
  }
  if (navigation.status === 404) findings.push('The published Ticketing deployment does not expose the prepared navigation endpoint.');
  else if (navigation.status !== 401) findings.push('The published navigation endpoint authentication guard is not verified.');
  if (directory.clerkAuthStatus === 'signed-out') findings.push('The registry probe reached Clerk signed-out handling; Portal navigation requires its browser session, not a Ticketing bearer token.');
  const authenticatedRegistry = { status: 'not-tested', systems: [] };
  if (accessToken && issuerVerified && endpoints.userinfo_endpoint
      && new URL(endpoints.userinfo_endpoint).origin === source.origin) {
    // Only an explicitly supplied authorized test token is used. Never read app sessions.
    if (typeof accessToken !== 'string' || /[\r\n]/.test(accessToken)) throw new Error('Invalid verification token.');
    const userInfo = await probe(new URL(endpoints.userinfo_endpoint), request, { Authorization: `Bearer ${accessToken}` });
    if (userInfo.status === 200 && typeof userInfo.body?.sub === 'string' && userInfo.body.sub) {
      try {
        const catalog = validateCatalog(userInfo.body, userInfo.body.sub, { allowLocalHttp: false });
        centralNavigation.losUserInfoCatalog = { status: 'verified-for-supplied-test-token', schemaVerified: true };
        authenticatedRegistry.status = 'verified-for-supplied-test-token';
        authenticatedRegistry.systems = catalog.systems;
      } catch {
        centralNavigation.losUserInfoCatalog.status = 'absent-or-invalid-for-supplied-test-token';
        authenticatedRegistry.status = 'catalog-absent-or-invalid';
        findings.push('UserInfo did not provide the documented scoped navigation catalog.');
      }
    } else { authenticatedRegistry.status = 'test-token-not-verified'; findings.push('The explicitly supplied test token was not verified by LOS UserInfo.'); }
  } else { findings.push('No authorized live test token was supplied; registry grants and full names are unverified.'); }
  const deployedSha = typeof version.body?.sourceSha256 === 'string' ? version.body.sourceSha256 : null;
  return {
    centralNavigation,
    checkedAt: new Date().toISOString(), scope: 'read-only-integration-preflight', publicationRecommended: false,
    issuer: source.href, registryUrl: registry.href, discovery: { status: discovery.status, issuerVerified,
      scopes: metadata?.scopes_supported || [], endpoints },
    unauthenticatedRegistry: { status: directory.status, clerkAuthStatus: directory.clerkAuthStatus },
    authenticatedRegistry, publishedTicketing: { origin: ticketing.origin, navigationStatus: navigation.status,
      sourceSha256: deployedSha, matchesWorkspace: deployedSha && workspaceSourceSha256 ? deployedSha === workspaceSourceSha256 : null },
    realCrossSystemBrowserVerification: 'not-performed', findings,
    requiredProjects: ['LOS Portal'],
    requiredContract: ['Integration guide/source', 'Confirmed central navigation deployment URL and route formats',
      'Published registry/client/callback verification and los:systems deployment', 'Authorized live test access'],
  };
}
