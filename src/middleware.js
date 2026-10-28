// Auth guards used across the API.
import { ssoLoginUrl } from './routes/sso.js';

export function requireAuth(req, res, next) {
  if (!req.session?.userId) {
    return res.status(401).json({ code: 'SESSION_AUTH_REQUIRED', error: 'Not authenticated.', loginUrl: ssoLoginUrl() });
  }
  next();
}

// Factory: requireRole('admin') or requireRole('personnel', 'admin')
export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.session?.userId) {
      return res.status(401).json({ code: 'SESSION_AUTH_REQUIRED', error: 'Not authenticated.', loginUrl: ssoLoginUrl() });
    }
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Insufficient permissions.' });
    }
    next();
  };
}
