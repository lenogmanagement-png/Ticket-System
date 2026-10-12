import pg from 'pg';
import { targetId } from '../src/launchTarget.js';
if (!process.env.LENOG_DATABASE_URL) {
  let db;
  try {
    if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET === 'dev-secret-change-me') {
      throw new Error('A persistent session signing secret is required.');
    }
    process.env.NODE_ENV = 'production'; process.env.DATABASE_BACKEND = 'postgres';
    db = (await import('../src/runtimeDb.js')).default;
    await db.ready();
    const counts = await db.prepare('SELECT (SELECT count(*) FROM users) AS users, (SELECT count(*) FROM tickets) AS tickets').get();
    console.log(JSON.stringify({ ready: true, storageMode: db.storageMode, ...counts,
      schema: 'compatible', readonly: true, launchMarkerRequired: false,
      externalBackupAndLivePortalNotVerified: true }));
  } catch (error) {
    console.error('Managed database check failed:', error.code || error.message);
    process.exitCode = 1;
  } finally { await db?.close(); }
} else {
const identity = targetId(process.env.LENOG_DATABASE_URL);
if (!process.env.LENOG_LAUNCH_ID || !process.env.SESSION_SECRET || process.env.SESSION_SECRET === 'dev-secret-change-me') {
  throw new Error('Launch identity and a persistent session signing secret are required.');
}
const pool = new pg.Pool({ connectionString: process.env.LENOG_DATABASE_URL, connectionTimeoutMillis: 10000 });
try {
  const { rows } = await pool.query('SELECT launch_id, target_id FROM public.lenog_launch WHERE singleton');
  if (rows[0]?.launch_id !== process.env.LENOG_LAUNCH_ID || rows[0]?.target_id !== identity) throw new Error('Launch identity mismatch');
  process.env.NODE_ENV = 'production'; process.env.DATABASE_BACKEND = 'postgres';
  const db = (await import('../src/runtimeDb.js')).default;
  try { await db.ready(); } finally { await db.close(); }
  const { rows: backups } = await pool.query('SELECT verified_at FROM public.backup_runs ORDER BY verified_at DESC LIMIT 1');
  if (!backups[0] || Date.now() - new Date(backups[0].verified_at).getTime() > 2 * 60 * 60 * 1000) {
    throw new Error('No verified external backup in the last two hours. Start/check the independent backup worker.');
  }
  const { rows: counts } = await pool.query('SELECT (SELECT count(*) FROM users) AS users, (SELECT count(*) FROM tickets) AS tickets');
  console.log(JSON.stringify({ ready: true, ...counts[0], recentExternalBackup: true, schema: 'compatible',
    livePortalAndReplitDeploymentStillRequireVerification: true }));
} catch (error) { console.error('Launch check failed:', error.code || error.message); process.exitCode = 1; }
finally { await pool.end(); }
}
