import { Router } from '../asyncRouter.js';
import { createCapaAdapter } from '../integrations/capa/adapter.js';
import { CapaError } from '../integrations/capa/contract.js';

export function createCapaRouter({ adapter = createCapaAdapter(), loginUrl = () => undefined, simulation = null } = {}) {
  const router = Router();
  router.use((req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (simulation) {
      res.set('X-LENOG-CAPA-Mode', 'simulation');
      const send = res.json.bind(res);
      res.json = body => send({ ...body, integration: simulation });
    }
    if (!req.user || req.session?.userId !== req.user.id) {
      return res.status(401).json({ code: 'CAPA_SESSION_REQUIRED', error: 'Sign in to LENOG Management System to view CAPA.', loginUrl: loginUrl() });
    }
    if (!['GET', 'HEAD'].includes(req.method)) return res.set('Allow', 'GET, HEAD').status(405).json({ code: 'CAPA_READ_ONLY', error: 'CAPA integration is read-only.' });
    if (!simulation && req.get('X-LENOG-CAPA-Test-Scenario')) return res.status(400).json({ code: 'CAPA_SIMULATION_DISABLED', error: 'CAPA test scenarios are unavailable in this environment.' });
    next();
  });
  const handle = operation => async (req, res) => {
    try {
      const portal = req.session.portal;
      const identity = simulation ? { userId: req.user.id, issuer: 'urn:lenog:capa-simulator', subject: `test-user-${req.user.id}` } : portal && portal.expiresAt > Date.now()
        ? { userId: req.user.id, issuer: portal.issuer, subject: portal.sub } : null;
      const query = new URLSearchParams(new URL(req.originalUrl, 'http://management.local').search);
      if (req.path !== '/reports' && query.size) throw new CapaError(400, 'CAPA_INVALID_QUERY', 'This CAPA endpoint does not accept query parameters.');
      const body = await operation({ identity, simulationScenario: simulation ? req.get('X-LENOG-CAPA-Test-Scenario') || 'normal' : undefined }, query, req.params.id);
      res.json(body);
    } catch (error) {
      const safe = error instanceof CapaError ? error : new CapaError(503, 'CAPA_CONNECTION_ERROR', 'Unable to connect to OPS CAPA. Try again later.');
      res.status(safe.status).json({ code: safe.code, error: safe.message });
    }
  };
  router.get('/config', (_req, res) => res.json({ mode: simulation ? 'simulation' : 'disabled' }));
  router.get('/reports', handle((context, query) => adapter.list(context, query)));
  router.get('/reports/:id', handle((context, _query, id) => adapter.detail(context, id)));
  router.get('/dashboard', handle(context => adapter.dashboard(context)));
  router.use((_req, res) => res.status(404).json({ code: 'CAPA_NOT_FOUND', error: 'CAPA endpoint not found.' }));
  return router;
}
