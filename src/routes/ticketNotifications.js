import { attachTicketAccess, isTicketSuperAdmin, ticketScope } from '../ticketAccess.js';
import { asyncHandler } from '../asyncRouter.js';
import { requireRouting } from '../systemCategories.js';
import { Router } from '../asyncRouter.js';
import db from '../runtimeDb.js';
import { requireAuth } from '../middleware.js';
import { objectBody } from '../requestValidation.js';
const router = Router();
router.use(requireAuth);
router.use(asyncHandler(attachTicketAccess(db)));
router.use((_req, _res, next) => { requireRouting(db); next(); });
router.get('/', async (req, res) => {
  // Reassignment or removal revokes visibility even for previously delivered notifications.
  const access = ticketScope(req.user);
  const notifications = await db.prepare(`SELECT n.* FROM ticket_notifications n JOIN tickets t ON t.id = n.ticket_id
    WHERE n.user_id = ? AND ${access.clause}
    AND (? = 1 OR NOT EXISTS (SELECT 1 FROM ticket_events e WHERE e.ticket_id = t.id AND e.action = 'admin_delete'))
    ORDER BY n.created_at DESC, n.id DESC LIMIT 100`).all(req.user.id, ...access.params, isTicketSuperAdmin(req.user) ? 1 : 0);
  const preferences = await db.prepare('SELECT assignment, status FROM ticket_notification_preferences WHERE user_id = ?').get(req.user.id)
    || { assignment: 1, status: 1 };
  res.set('Cache-Control', 'private, no-store');
  res.json({ notifications, preferences });
});
router.patch('/preferences', objectBody, async (req, res) => {
  if (typeof req.body.assignment !== 'boolean' || typeof req.body.status !== 'boolean') return res.status(400).json({ error: 'Notification preferences must be boolean.' });
  await db.prepare(`INSERT INTO ticket_notification_preferences(user_id,assignment,status) VALUES (?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET assignment=excluded.assignment,status=excluded.status`)
    .run(req.user.id, +req.body.assignment, +req.body.status);
  res.json({ saved: true });
});
router.patch('/:id/read', async (req, res) => {
  await db.prepare("UPDATE ticket_notifications SET read_at = COALESCE(read_at, datetime('now')) WHERE id = ? AND user_id = ?")
    .run(req.params.id, req.user.id);
  res.json({ saved: true });
});
export default router;
