// Browser mutations must originate from this application. OIDC callbacks are GET.
// Server-to-server clients without browser headers remain supported.
export function sameOriginMutations(req, res, next) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
  if (req.get('sec-fetch-site') === 'cross-site') {
    return res.status(403).json({ error: 'Open Ticketing directly before making changes.' });
  }
  const origin = req.get('origin');
  if (origin) {
    try {
      if (new URL(origin).origin !== `${req.protocol}://${req.get('host')}`) throw new Error();
    } catch {
      return res.status(403).json({ error: 'Requests must originate from this Ticketing application.' });
    }
  }
  next();
}
