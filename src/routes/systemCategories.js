import { attachTicketAccess, isTicketSuperAdmin } from '../ticketAccess.js';
import { asyncHandler } from '../asyncRouter.js';
import { requireRouting } from '../systemCategories.js';
import { randomUUID } from 'node:crypto';
import { Router } from '../asyncRouter.js';
import db from '../runtimeDb.js';
import { requireAuth } from '../middleware.js';
import { objectBody } from '../requestValidation.js';
import { categoryRoute, saveCategory, error } from '../systemCategories.js';
import { ACTIVE_TICKETS } from '../ticketRetention.js';

const router = Router();
router.use(requireAuth);
router.use(asyncHandler(attachTicketAccess(db)));
router.use((_req, _res, next) => { requireRouting(db); next(); });
router.get('/', async (req, res) => {
  const admin = isTicketSuperAdmin(req.user) && req.query.manage === '1';
  if (req.query.manage === '1' && !admin) throw error(403, 'Administrator access required.');
  const rows = await db.prepare(`SELECT * FROM system_categories ${admin ? '' : 'WHERE active = 1'} ORDER BY name`).all();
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
async function save(req, res) {
  const id = req.params.id || randomUUID();
  await saveCategory(db, req.user.id, id, req.body, Boolean(req.params.id));
  res.status(req.params.id ? 200 : 201).json({ id });
}
router.post('/', objectBody, save);
router.patch('/:id', objectBody, save);
export default router;
