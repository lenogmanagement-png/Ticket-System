import { Router } from '../asyncRouter.js';
import { authorizedSystems, centralUrls, systemId, NavigationError } from '../losNavigation.js';
import { navigationProfile } from './sso.js';

const router = Router();
const escape = value => String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
async function systems(req) {
  if (!req.user || !req.session?.userId) throw new NavigationError(401, 'Your Ticketing session has expired. Use the central selector.');
  return authorizedSystems(req.session.portal, { profileLoader: portal => navigationProfile(portal, req.session.userId) });
}
function report(_req, res, error, html = false) {
  const status = error instanceof NavigationError ? error.status : 503;
  const message = error instanceof NavigationError ? error.message : 'LOS system directory is temporarily unavailable.';
  let selectorUrl;
  try { selectorUrl = centralUrls().selectorUrl; } catch { /* Missing trusted configuration: do not invent a URL. */ }
  if (!html) return res.status(status).json({ error: message, ...(selectorUrl ? { selectorUrl } : {}) });
  res.status(status).type('html').send(`<!doctype html><html lang="en"><head>
    <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Switch System — LENOG</title><script src="/js/theme.js"></script><link rel="stylesheet" href="/css/styles.css">
    </head><body><main class="auth-wrap"><section class="card auth-card">
    <h1>Switch System</h1><p role="alert">${escape(message)}</p>
    ${selectorUrl ? `<p><a class="btn primary" href="${escape(selectorUrl)}">Open LOS system selector</a></p>` : ''}
    <p><a href="/">Back to LENOG Management System</a></p><a href="/api/auth/lenog/home">Home — Your Systems</a>
    </section></main></body></html>`);
}
router.get('/systems', async (req, res) => {
  try { res.json(await systems(req)); } catch (error) { report(req, res, error); }
});
// Retain the earlier local route for bookmarks, but never launch a module URL directly.
router.get('/systems/:id/open', async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!systemId(id) || String(id) !== req.params.id) throw new NavigationError(400, 'Invalid system selection.');
    const catalog = await systems(req);
    const approved = catalog.authorized_systems.find(row => row.id === id);
    if (!approved || id === catalog.current_system_id) throw new NavigationError(403, 'This system is not available for switching.');
    res.redirect(303, approved.href);
  } catch (error) { report(req, res, error, true); }
});
export default router;
