import { readFileSync } from 'node:fs';

// Official handover synthetic examples. Never imported by application code.
export const fixture = name => JSON.parse(readFileSync(new URL(`./fixtures/capa/${name}.json`, import.meta.url), 'utf8'));
export const capaEnvironment = overrides => ({
  NODE_ENV: 'development', REPLIT_DEPLOYMENT: '0', LENOG_CAPA_ENABLED: 'true',
  LENOG_CAPA_DEVELOPMENT_VERIFIED: 'true', LENOG_CAPA_AUTHORIZATION_VERIFIED: 'true', LENOG_CAPA_ACTIVATION_APPROVED: 'true',
  LENOG_CAPA_AUTH_MODE: 'delegated_user', LENOG_OPS_CAPA_BASE_URL: 'https://ops-fixture.test/api/integrations/capa/v1',
  LENOG_OPS_CAPA_APPROVED_ORIGIN: 'https://ops-fixture.test', LENOG_CAPA_OIDC_ISSUER: 'https://identity-fixture.test/api',
  LENOG_CAPA_CLIENT_ID: 'synthetic-management-client', LENOG_CAPA_REDIRECT_URI: 'https://management-fixture.test/api/capa/authorization/callback',
  LENOG_CAPA_RESOURCE_AUDIENCE: 'synthetic-ops-capa', LENOG_CAPA_READ_SCOPE: 'ops:capa:read',
  LENOG_CAPA_CLIENT_AUTH_METHOD: 'private_key_jwt', LENOG_CAPA_CREDENTIAL_REFERENCE: 'synthetic-reference-only',
  LENOG_CAPA_MAX_RETRIES: '0', ...overrides,
});
export const capaContext = (userId = 1) => ({ identity: { userId, issuer: 'https://management-identity.test/api', subject: `management-${userId}` } });
export const fixtureCredential = identity => ({
  verified: true, managementUserId: identity.userId, managementIssuer: identity.issuer, managementSubject: identity.subject,
  resourceSubject: `ops-${identity.userId}`, issuer: 'https://identity-fixture.test/api', audience: 'synthetic-ops-capa',
  clientId: 'synthetic-management-client', scopes: ['ops:capa:read'], expiresAt: Date.now() + 60000, notBefore: Date.now() - 1000,
  accessToken: `synthetic-access-${identity.userId}`,
});
export const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
