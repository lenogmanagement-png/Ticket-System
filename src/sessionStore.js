// Shared database-backed sessions survive process restarts and work across instances.
import session from 'express-session';
import db from './runtimeDb.js';

const Store = session.Store;

const THIRTY_DAYS = 1000 * 60 * 60 * 24 * 30;
export const SESSION_COOKIE = 'connect.sid';

// Persistent (survives tab closes and browser restarts) for 30 days. The cookie
// only holds the signed session id; user data stays server-side in `sessions`.
// 'auto' marks it Secure whenever the request arrived over HTTPS.
export const sessionCookieOptions = {
  httpOnly: true,
  sameSite: 'lax',
  secure: 'auto',
  maxAge: THIRTY_DAYS,
  path: '/',
};

// Expire the session cookie in the browser. Uses the same name/path/flags it was
// set with (minus maxAge, which would otherwise re-extend it).
export function clearSessionCookie(req, res) {
  res.clearCookie(SESSION_COOKIE, {
    httpOnly: true,
    sameSite: sessionCookieOptions.sameSite,
    secure: req.secure,
    path: sessionCookieOptions.path,
  });
}

export default class DatabaseSessionStore extends Store {
  constructor() {
    super();
    this.getStmt = db.prepare('SELECT data, expires FROM sessions WHERE sid = ?');
    this.setStmt = db.prepare(
      `INSERT INTO sessions (sid, expires, data) VALUES (?, ?, ?)
       ON CONFLICT(sid) DO UPDATE SET expires = excluded.expires, data = excluded.data`
    );
    this.delStmt = db.prepare('DELETE FROM sessions WHERE sid = ?');
    this.touchStmt = db.prepare('UPDATE sessions SET expires = ? WHERE sid = ?');

    // Drop expired sessions and throttle buckets hourly. Startup never writes.
    const pruneStmt = db.prepare('DELETE FROM sessions WHERE expires < ?');
    const pruneAttempts = db.prepare('DELETE FROM login_attempts WHERE expires < ?');
    const prune = () => Promise.all([pruneStmt.run(Date.now()), pruneAttempts.run(Date.now())]).catch(error =>
      console.error('Session cleanup failed:', error.code || error.name));
    setInterval(prune, 1000 * 60 * 60).unref();
  }

  // express-session passes epoch-ms expiry via the cookie; fall back to 30 days.
  #expiry(sess) {
    const ms = sess?.cookie?.expires
      ? new Date(sess.cookie.expires).getTime()
      : Date.now() + THIRTY_DAYS;
    return ms;
  }

  async get(sid, cb) {
    try {
      const row = await this.getStmt.get(sid);
      if (!row) return cb(null, null);
      if (row.expires < Date.now()) {
        await this.delStmt.run(sid);
        return cb(null, null);
      }
      cb(null, JSON.parse(row.data));
    } catch (err) {
      cb(err);
    }
  }

  async set(sid, sess, cb) {
    try {
      await this.setStmt.run(sid, this.#expiry(sess), JSON.stringify(sess));
      cb && cb(null);
    } catch (err) {
      cb && cb(err);
    }
  }

  async destroy(sid, cb) {
    try {
      await this.delStmt.run(sid);
      cb && cb(null);
    } catch (err) {
      cb && cb(err);
    }
  }

  async touch(sid, sess, cb) {
    try {
      await this.touchStmt.run(this.#expiry(sess), sid);
      cb && cb(null);
    } catch (err) {
      cb && cb(err);
    }
  }
}
