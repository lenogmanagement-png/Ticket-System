// TEST DATA only. No production entry point imports this fixture authority.
// Models the approved session-bound provider seam; does not implement live OPS auth.
import { randomBytes, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, relative } from 'node:path';
import { createCapaAdapter } from '../src/integrations/capa/adapter.js';
import { CapaError } from '../src/integrations/capa/contract.js';
import { createCapaSimulation } from '../src/integrations/capa/development/simulator.js';
import { capaSimulationPermitted } from '../src/integrations/capa/runtime.js';

const origin = 'https://ops-session-bridge-fixture.invalid';
const configuration = Object.freeze({ ready: true, baseUrl: `${origin}/api/integrations/capa/v1`,
  issuer: 'urn:test-data:ops-session-authority', clientId: 'test-data-session-bridge',
  audience: 'test-data-capa-resource', scope: 'test:capa:read', timeoutMs: 2000, maxRetries: 0 });
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' },
});
const authRequired = () => new CapaError(403, 'CAPA_OPS_AUTH_REQUIRED', 'TEST DATA — OPS session authorization required.');
function identityKey(identity) {
  if (!Number.isSafeInteger(identity?.userId) || identity.userId < 1
      || typeof identity.issuer !== 'string' || !identity.issuer
      || typeof identity.subject !== 'string' || !identity.subject) throw authRequired();
  return JSON.stringify([identity.userId, identity.issuer, identity.subject]);
}

export function createCapaSessionBridgeFixture(options) {
  const location = relative(realpathSync(tmpdir()), realpathSync(options.root));
  if (!location || location.startsWith('..') || isAbsolute(location) || !capaSimulationPermitted(options)) {
    throw new Error('Session bridge fixtures require temporary isolated Development Preview storage.');
  }
  const simulation = createCapaSimulation(options);
  const managementSessions = new Map(), opsSessions = new Map(), mappings = new Map(), credentials = new Map();
  const requests = [];
  function boundSession(identity) {
    const key = identityKey(identity), mapping = mappings.get(key);
    const management = managementSessions.get(mapping?.managementSessionId);
    const ops = opsSessions.get(mapping?.opsSessionId);
    const now = Date.now();
    if (!mapping || !management?.active || !Number.isFinite(management.expiresAt) || management.expiresAt <= now || management.identityKey !== key
        || !ops?.active || !Number.isFinite(ops.expiresAt) || ops.expiresAt <= now || ops.subject !== mapping.resourceSubject) throw authRequired();
    if (!ops.approved || !ops.canReadCapa) {
      throw new CapaError(403, 'CAPA_FORBIDDEN', 'TEST DATA — OPS CAPA permission denied.');
    }
    return { mapping, management, ops };
  }
  async function credentialProvider(identity, { signal } = {}) {
    if (signal?.aborted) throw authRequired();
    const { mapping, management, ops } = boundSession(identity);
    const now = Date.now();
    const credential = Object.freeze({ verified: true, managementUserId: identity.userId,
      managementIssuer: identity.issuer, managementSubject: identity.subject, resourceSubject: ops.subject,
      issuer: configuration.issuer, clientId: configuration.clientId, audience: configuration.audience,
      scopes: Object.freeze([configuration.scope]), notBefore: now,
      expiresAt: Math.min(now + 60000, management.expiresAt, ops.expiresAt),
      accessToken: `test-data-capa-${randomBytes(24).toString('base64url')}` });
    credentials.set(credential.accessToken, { credential, identity: { ...identity }, mapping });
    return credential;
  }
  // In-memory resource validator. Never calls fetch, opens sockets or reads an OPS database.
  async function transport(address, init = {}) {
    const url = new URL(address);
    if (url.origin !== origin) return json({ error: 'TEST DATA — Unapproved resource origin' }, 404);
    if (init.method !== 'GET') return json({ error: 'TEST DATA — Read-only resource' }, 405);
    const headers = new Headers(init.headers);
    if (headers.has('Cookie')) return json({ error: 'TEST DATA — Cookie forwarding forbidden' }, 403);
    const token = headers.get('Authorization')?.replace(/^Bearer /, '');
    const entry = credentials.get(token);
    if (!entry || entry.credential.expiresAt <= Date.now()) return json({ error: 'TEST DATA — Invalid credential' }, 401);
    try {
      const current = boundSession(entry.identity);
      if (current.mapping !== entry.mapping) throw authRequired();
    } catch (error) {
      return json({ error: 'TEST DATA — Authorization revoked' }, error.code === 'CAPA_FORBIDDEN' ? 403 : 401);
    }
    requests.push({ method: init.method, path: url.pathname, userId: entry.identity.userId });
    const context = { identity: entry.identity };
    if (url.pathname === '/api/integrations/capa/v1/reports') {
      return json(await simulation.adapter.list(context, url.searchParams));
    }
    const detail = url.pathname.match(/^\/api\/integrations\/capa\/v1\/reports\/([1-9]\d*)$/);
    if (detail && !url.search) return json(await simulation.adapter.detail(context, detail[1]));
    return json({ error: 'TEST DATA — Unsupported namespace' }, 404);
  }
  const reader = createCapaAdapter({ configuration, credentialProvider, fetchImpl: transport });
  const label = result => ({ ...result, integration: simulation.simulation });
  const adapter = Object.freeze({
    async list(context, query) { return label(await reader.list(context, query)); },
    async detail(context, id) { return label(await reader.detail(context, id)); },
    async dashboard(context) { return label({ ...await reader.dashboard(context), source: 'TEST DATA — Fixture session bridge' }); },
  });
  return {
    adapter, configuration, credentialProvider, transport, requests,
    managementSessions, opsSessions, mappings, credentials,
    managementSession(identity) {
      const id = randomUUID();
      managementSessions.set(id, { identityKey: identityKey(identity), active: true, expiresAt: Date.now() + 3600000 });
      return id;
    },
    opsSession(subject) {
      const id = randomUUID();
      opsSessions.set(id, { subject, active: true, approved: true, canReadCapa: true, expiresAt: Date.now() + 3600000 });
      return id;
    },
    link(identity, managementSessionId, opsSessionId) {
      const key = identityKey(identity), management = managementSessions.get(managementSessionId), ops = opsSessions.get(opsSessionId);
      if (management?.identityKey !== key || typeof ops?.subject !== 'string' || !ops.subject) throw authRequired();
      if ([...mappings].some(([other, mapping]) => other !== key && mapping.resourceSubject === ops.subject)) throw authRequired();
      mappings.set(key, { managementSessionId, opsSessionId, resourceSubject: ops.subject });
    },
  };
}
