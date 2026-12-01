import { attachTicketAccess, isTicketSuperAdmin } from '../ticketAccess.js';
import { asyncHandler } from '../asyncRouter.js';
import { requireRouting } from '../systemCategories.js';
import { randomUUID } from 'node:crypto';
import { Router } from '../asyncRouter.js';
import db from '../runtimeDb.js';
import { requireAuth } from '../middleware.js';
import { objectBody } from '../requestValidation.js';
import { categoryRoute, saveCategory, error } from '../systemCategories.js';
import { routingConfigurationUnavailable } from '../routingAvailability.js';
import { ACTIVE_TICKETS } from '../ticketRetention.js';

const router = Router();
router.use(requireAuth);
router.use(asyncHandler(attachTicketAccess(db)));
router.use((_req, _res, next) => { requireRouting(db); next(); });
router.get('/', async (req, res) => {
  const admin = isTicketSuperAdmin(req.user) && req.query.manage === '1';
  if (req.query.manage === '1' && !admin) throw error(403, 'Administrator access required.');
  const rows = await db.prepare(`SELECT * FROM system_categories ${admin ? '' : 'WHERE active = 1'} ORDER BY name`).all();
  if (!admin && !rows.length) throw Object.assign(error(503, 'No active System Categories are configured. Submit for Admin Triage.'), { code: 'SYSTEM_CATEGORY_CONFIGURATION_UNAVAILABLE' });
  const categories = await Promise.all(rows.map(async c => {
    const route = await categoryRoute(db, c);
    if (!admin) return { id: c.id, name: c.name, ...route };
    const { total } = await db.prepare(`SELECT count(*) AS total FROM tickets t WHERE system_category_id = ? AND status NOT IN ('Done','Closed') AND ${ACTIVE_TICKETS}`).get(c.id);
    return { ...c, ...route, open_tickets: total };
  }));
  res.set('Cache-Control', 'private, no-store');
  res.json({ categories });
});
router.use((req, res, next) => isTicketSuperAdmin(req.user) ? next() : res.status(403).json({ error: 'OEBT Super Admin access required.' }));
router.get('/:id/history', async (req, res) => {
  res.json({ events: await db.prepare(`SELECT e.*, u.name AS actor_name FROM system_category_events e
    LEFT JOIN users u ON u.id = e.actor_id WHERE e.category_id = ? ORDER BY e.created_at, e.id`).all(req.params.id) });
});
// Seed rows are not published, so categories created in the Admin UI under
// these names keep the same stable key in every environment.
const STABLE_CATEGORY_IDS = {
  'project hub': 'project-hub',
  'los': 'los',
  'lenog operating system': 'los',
  'lenog operating system (los)': 'los',
  'fms': 'fms',
  'fms management system': 'fms',
};
async function save(req, res) {
  const name = typeof req.body.name === 'string' ? req.body.name.trim().toLowerCase() : '';
  const id = req.params.id || STABLE_CATEGORY_IDS[name] || randomUUID();
  await saveCategory(db, req.user.id, id, req.body, Boolean(req.params.id));
  res.status(req.params.id ? 200 : 201).json({ id });
}
router.post('/', objectBody, save);
router.patch('/:id', objectBody, save);
router.use((cause, req, res, next) => {
  if (req.method === 'GET' && req.path === '/' && req.query.manage !== '1'
      && (cause.code === 'SYSTEM_CATEGORY_CONFIGURATION_UNAVAILABLE' || routingConfigurationUnavailable(cause))) {
    return res.status(503).json({ code: 'SYSTEM_CATEGORY_CONFIGURATION_UNAVAILABLE',
      error: 'System Category configuration is unavailable. Tickets can still be submitted for Admin Triage.' });
  }
  next(cause);
});
export default router;
