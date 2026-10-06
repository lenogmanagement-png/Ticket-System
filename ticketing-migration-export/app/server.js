import express from 'express';
import session from 'express-session';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

import db from './src/db.js';
import SqliteSessionStore, { SESSION_COOKIE, sessionCookieOptions, clearSessionCookie } from './src/sessionStore.js';
import authRoutes from './src/routes/auth.js';
import ticketRoutes from './src/routes/tickets.js';
import userRoutes from './src/routes/users.js';
import dashboardRoutes from './src/routes/dashboard.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 5000;

// Behind Replit's HTTPS proxy: trust X-Forwarded-Proto so secure cookies are issued.
app.set('trust proxy', 1);

app.use(express.json());
app.use(
  session({
    name: SESSION_COOKIE,
    store: new SqliteSessionStore(),
    secret: process.env.SESSION_SECRET, // [EXPORT REDACTION] hard-coded fallback removed; not to be reused. Portal auth replaces this session setup.
    resave: false,
    saveUninitialized: false,
    cookie: sessionCookieOptions,
  })
);

// Load the current user onto req.user for every request (if logged in).
app.use((req, res, next) => {
  if (req.session.userId) {
    req.user = db
      .prepare("SELECT id, name, email, role FROM users WHERE id = ? AND status = 'active' AND deleted_at IS NULL")
      .get(req.session.userId);
    // Session points at a deleted or no-longer-active user — end it entirely.
    if (!req.user) {
      clearSessionCookie(req, res);
      return req.session.destroy(() => next());
    }
  }
  next();
});

app.use('/api/auth', authRoutes);
app.use('/api/tickets', ticketRoutes);
app.use('/api/users', userRoutes);
app.use('/api/dashboard', dashboardRoutes);

app.use(express.static(join(__dirname, 'public')));

// JSON 404 for unmatched API routes.
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Ticketing system running on http://localhost:${PORT}`);
});
