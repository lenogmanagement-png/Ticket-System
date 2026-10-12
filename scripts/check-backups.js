import pg from 'pg';
import { targetId } from '../src/launchTarget.js';

// Run from an independent monitor. A stale/missing backup produces nonzero exit.
const identity = targetId(process.env.LENOG_DATABASE_URL);
const pool = new pg.Pool({ connectionString: process.env.LENOG_DATABASE_URL, connectionTimeoutMillis: 10000 });
try {
  const { rows } = await pool.query('SELECT launch_id, target_id FROM public.lenog_launch WHERE singleton');
  if (rows[0]?.launch_id !== process.env.LENOG_LAUNCH_ID || rows[0]?.target_id !== identity) throw new Error('Launch mismatch');
  const { rows: backups } = await pool.query('SELECT verified_at FROM public.backup_runs ORDER BY verified_at DESC LIMIT 1');
  const age = backups[0] ? Date.now() - new Date(backups[0].verified_at).getTime() : Infinity;
  if (age < 0 || age > 2 * 60 * 60000) throw new Error('No verified backup in the last two hours');
  console.log(JSON.stringify({ status: 'ok', backupAgeMinutes: Math.round(age / 60000) }));
} catch (error) {
  console.error('Backup monitor failed:', error.code || error.message);
  process.exitCode = 1;
} finally { await pool.end(); }
