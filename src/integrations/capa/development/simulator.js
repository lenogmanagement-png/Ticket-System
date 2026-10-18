import { setTimeout as delay } from 'node:timers/promises';
import { createCapaAdapter } from '../adapter.js';
import { CapaError } from '../contract.js';
import { opsSchema } from '../contract.js';
import { capaSimulationPermitted } from '../runtime.js';
import { syntheticCapaReports } from './fixtures.js';

const origin = 'https://ops-capa-simulator.invalid';
const scenarios = Object.freeze([
  { value: 'normal', label: 'TEST DATA — Normal (60 reports)' },
  { value: 'empty', label: 'TEST DATA — Empty register' },
  { value: 'unauthenticated', label: 'TEST DATA — OPS authentication rejected' },
  { value: 'forbidden', label: 'TEST DATA — OPS permission denied' },
  { value: 'unavailable', label: 'TEST DATA — API unavailable' },
  { value: 'retry', label: 'TEST DATA — Transient failure then recovery' },
]);
const configuration = Object.freeze({ ready: true, baseUrl: `${origin}/api/integrations/capa/v1`,
  issuer: origin, clientId: 'test-data-simulator', audience: 'test-data-capa', scope: 'test:capa:read', timeoutMs: 2000, maxRetries: 1 });
const capabilities = Object.fromEntries(Object.entries(opsSchema.$defs.Capabilities.properties).map(([key, rule]) => [key, rule.const]));
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

export function createCapaSimulation(options) {
  if (!capaSimulationPermitted(options)) throw new Error('CAPA simulation requires the isolated Development Preview.');
  const reports = syntheticCapaReports();
  function scoped(context) {
    const identity = context.identity;
    const scenario = context.simulationScenario || 'normal';
    if (!scenarios.some(item => item.value === scenario)) throw new CapaError(400, 'CAPA_INVALID_SCENARIO', 'Choose a supported TEST DATA scenario.');
    const attempts = new Map();
    const credentialProvider = async person => ({ verified: true,
      managementUserId: person.userId, managementIssuer: person.issuer, managementSubject: person.subject,
      resourceSubject: `test-data-${person.userId}`, issuer: origin, clientId: configuration.clientId,
      audience: configuration.audience, scopes: [configuration.scope], expiresAt: Date.now() + 60000,
      notBefore: Date.now() - 1000, accessToken: `test-data-${person.userId}` });
    // This transport NEVER calls fetch, opens a socket, or reads a database.
    const fetchImpl = async (address, init) => {
      const url = new URL(address);
      if (url.origin !== origin || init.method !== 'GET') return json({ error: 'TEST DATA — Unsupported request' }, 405);
      await delay(100, undefined, { signal: init.signal });
      if (!identity || init.headers.Authorization !== `Bearer test-data-${identity.userId}` || scenario === 'unauthenticated') {
        return json({ error: 'TEST DATA — Simulated authentication rejection' }, 401);
      }
      if (scenario === 'forbidden') return json({ error: 'TEST DATA — Simulated OEBT access denial' }, 403);
      const attempt = (attempts.get(address) || 0) + 1; attempts.set(address, attempt);
      if (scenario === 'unavailable' || (scenario === 'retry' && attempt === 1)) return json({ error: 'TEST DATA — Simulated outage' }, 503);
      const records = scenario === 'empty' ? [] : reports;
      if (url.pathname === '/api/integrations/capa/v1/reports') {
        const query = url.searchParams;
        const matching = records.filter(report => {
          const q = query.get('q')?.toLowerCase();
          if (q && !['capaNo', 'capaType', 'issuedBy', 'issuedTo', 'nonconformityDescription', 'problemDescription', 'eventTitle', 'rootCause']
            .some(key => String(report[key] ?? '').toLowerCase().includes(q))) return false;
          for (const key of ['status', 'capaType', 'issuedBy', 'issuedTo']) if (query.has(key) && report[key] !== query.get(key)) return false;
          if (query.has('dateIssuedFrom') && report.dateIssued < query.get('dateIssuedFrom')) return false;
          if (query.has('dateIssuedTo') && report.dateIssued > query.get('dateIssuedTo')) return false;
          return true;
        });
        const page = Number(query.get('page')), pageSize = Number(query.get('pageSize'));
        return json({ data: matching.slice((page - 1) * pageSize, page * pageSize),
          pagination: { page, pageSize, total: matching.length, totalPages: Math.ceil(matching.length / pageSize) }, capabilities });
      }
      const match = url.pathname.match(/^\/api\/integrations\/capa\/v1\/reports\/([1-9]\d*)$/);
      const report = match && records.find(row => row.id === Number(match[1]));
      return report ? json({ data: report, capabilities }) : json({ error: 'TEST DATA — Report not found' }, 404);
    };
    return createCapaAdapter({ configuration, credentialProvider, fetchImpl });
  }
  const adapter = Object.freeze({
    list(context, query) { return scoped(context).list(context, query); },
    detail(context, id) { return scoped(context).detail(context, id); },
    async dashboard(context) { return { ...await scoped(context).dashboard(context), source: 'TEST DATA — Simulated OPS' }; },
  });
  const simulation = Object.freeze({ mode: 'simulation', label: 'TEST DATA — Simulated OPS CAPA API', scenarios });
  return { adapter, simulation };
}
