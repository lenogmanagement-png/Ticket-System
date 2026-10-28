// Shared database-backed sessions survive process restarts and work across instances.
import session from 'express-session';
import db from './runtimeDb.js';
import { SSO_SESSION_MAX_AGE } from './sessionPolicy.js';
const snapshot = Symbol('loaded session snapshot');
const locks = new Map();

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
    this.insertStmt = db.prepare('INSERT INTO sessions (sid, expires, data) VALUES (?, ?, ?) ON CONFLICT(sid) DO NOTHING');
    this.updateStmt = db.prepare('UPDATE sessions SET expires = ?, data = ? WHERE sid = ? AND data = ? AND expires > ?');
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
    return sess.ssoLoginAt ? Math.min(ms,sess.ssoLoginAt+SSO_SESSION_MAX_AGE) : ms;
  }

  async get(sid, cb) {
    try {
      const row = await this.getStmt.get(sid);
      if (!row) return cb(null, null);
      if (row.expires < Date.now()) {
        await this.delStmt.run(sid);
        return cb(null, null);
      }
      const value=JSON.parse(row.data);Object.defineProperty(value,snapshot,{value:row.data,writable:true,configurable:true});cb(null,value);
    } catch (err) {
      cb(err);
    }
  }

  async set(sid, sess, cb) {
    try {
      const json=JSON.stringify(sess);
      const result=sess[snapshot]===undefined
        ? await this.insertStmt.run(sid,this.#expiry(sess),json)
        : await this.updateStmt.run(this.#expiry(sess),json,sid,sess[snapshot],Date.now());
      if(result.changes!==1)throw Object.assign(new Error('Session changed during this request. Recheck authentication before retrying.'),{code:'SESSION_WRITE_CONFLICT'});
      Object.defineProperty(sess,snapshot,{value:json,writable:true,configurable:true});
      cb && cb(null);
    } catch (err) {
      cb && cb(err);
    }
  }

  createSession(req,data) {
    const loaded=data[snapshot];super.createSession(req,data);
    if(loaded!==undefined)Object.defineProperty(req.session,snapshot,{value:loaded,writable:true,configurable:true});
    return req.session;
  }

  // Serialize credential refresh/revalidation per SID; PostgreSQL also locks
  // across instances. No business request or response runs inside this lock.
  async withLock(req,operation) {
    const sid=req.sessionID,prior=locks.get(sid)||Promise.resolve();
    let release;const gate=new Promise(resolve=>{release=resolve;});locks.set(sid,gate);
    await prior.catch(()=>{});
    try{
      const work=async()=>{
        if(db.kind==='postgres')await db.prepare('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))').get(`session:${sid}`);
        if(req.session?.[snapshot]!==undefined){
          const authenticationState=JSON.stringify(req.session,(key,value)=>key==='cookie'?undefined:value);
          try{await new Promise((resolve,reject)=>req.session.reload(error=>error?reject(error):resolve()));}
          catch(error){if(error.message!=='failed to load session')throw error;req.session=null;}
          // express-session retains its original saved hash across reload().
          // When another request renewed credentials, acknowledge that new
          // state while still locked; otherwise res.end() saves it again after
          // the lock is released and races newer credential/cookie snapshots.
          if(req.session&&authenticationState!==JSON.stringify(req.session,(key,value)=>key==='cookie'?undefined:value)){
            await new Promise((resolve,reject)=>req.session.save(error=>error?reject(error):resolve()));
          }
        }
        return operation();
      };
      return db.kind==='postgres'?await db.transaction(work)():await work();
    }finally{release();if(locks.get(sid)===gate)locks.delete(sid);}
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
