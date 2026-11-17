import { attachTicketAccess, isTicketSuperAdmin } from '../ticketAccess.js';
import { asyncHandler } from '../asyncRouter.js';
import { requireRouting } from '../systemCategories.js';
import { randomUUID } from 'node:crypto';
import { Router } from '../asyncRouter.js';
import db from '../runtimeDb.js';
import { requireAuth } from '../middleware.js';
import { objectBody } from '../requestValidation.js';
import { categoryRoute, eligibleFocal, assertAdmin, error } from '../systemCategories.js';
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
  const { name, active, primary_focal_id, backup_focal_id, default_queue } = req.body;
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 100 || typeof active !== 'boolean'
      || !['admin_triage', 'oebt_admin'].includes(default_queue)) throw error(400, 'Provide a category name, active flag and valid fallback queue.');
  if (primary_focal_id != null && primary_focal_id === backup_focal_id) throw error(400, 'Primary and backup focal persons must differ.');
  const id = req.params.id || randomUUID();
  await db.transaction(async () => {
    await assertAdmin(db, req.user.id);
    await eligibleFocal(db, primary_focal_id ?? null);
    await eligibleFocal(db, backup_focal_id ?? null);
    const before = await db.prepare(`SELECT * FROM system_categories WHERE id = ?${db.kind === 'postgres' ? ' FOR UPDATE' : ''}`).get(id);
    if (req.params.id && !before) throw error(404, 'System category not found.');
    const duplicate = await db.prepare('SELECT id FROM system_categories WHERE LOWER(name) = LOWER(?) AND id <> ?').get(name.trim(), id);
    if (duplicate) throw error(409, 'A category with that name already exists.');
    const after = { id, name: name.trim(), active: active ? 1 : 0, primary_focal_id: primary_focal_id ?? null,
      backup_focal_id: backup_focal_id ?? null, default_queue };
    const scopedUsers = [];
    for (const focalId of [after.primary_focal_id, after.backup_focal_id].filter(Boolean)) {
      const updated = await db.prepare("UPDATE users SET ticketing_scope = 'system_focal' WHERE id = ? AND ticketing_scope = 'legacy'").run(focalId);
      if (updated.changes) scopedUsers.push(focalId);
    }
    if (scopedUsers.length) {
      const { total } = await db.prepare(`SELECT count(*) AS total FROM users u WHERE u.role = 'admin' AND u.status = 'active'
        AND u.deleted_at IS NULL AND LOWER(u.email) <> 'isaac@lenog.com.my' AND u.ticketing_scope <> 'system_focal'
        AND (u.ticketing_scope = 'super_admin' OR NOT EXISTS (SELECT 1 FROM system_categories c WHERE c.primary_focal_id = u.id OR c.backup_focal_id = u.id))`).get();
      if (!total) throw error(409, 'Retain at least one authorized OEBT Super Admin before configuring an Admin as a System Focal.');
    }
    if (before && JSON.stringify(before) === JSON.stringify(after) && !scopedUsers.length) return;
    await db.prepare(`INSERT INTO system_categories(id,name,active,primary_focal_id,backup_focal_id,default_queue) VALUES (?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, active=excluded.active, primary_focal_id=excluded.primary_focal_id,
      backup_focal_id=excluded.backup_focal_id, default_queue=excluded.default_queue`)
      .run(id, after.name, after.active, after.primary_focal_id, after.backup_focal_id, after.default_queue);
    await db.prepare('INSERT INTO system_category_events(id,category_id,actor_id,before_config,after_config) VALUES (?,?,?,?,?)')
      .run(randomUUID(), id, req.user.id, before ? JSON.stringify(before) : null, JSON.stringify({ ...after, ...(scopedUsers.length ? { scoped_users: scopedUsers } : {}) }));
  })();
  res.status(req.params.id ? 200 : 201).json({ id });
}
router.post('/', objectBody, save);
router.patch('/:id', objectBody, save);
export default router;
