import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, createDecipheriv } from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { S3Client, GetObjectCommand } from '@aws-sdk/client-s3';
import { targetId } from '../src/launchTarget.js';

const tables = ['users', 'tickets', 'ticket_events', 'ticket_comments', 'ticket_attachments', 'sso_identities', 'sessions', 'audit_history', 'lenog_launch', 'backup_runs', 'submission_receipts', 'login_attempts'];

export async function restoreDrill(env = process.env, remote) {
  const sourceIdentity = targetId(env.LENOG_DATABASE_URL);
  const restoreIdentity = targetId(env.RESTORE_DATABASE_URL);
  if (restoreIdentity === sourceIdentity || (env.DATABASE_URL && restoreIdentity === targetId(env.DATABASE_URL))
      || restoreIdentity !== env.RESTORE_TARGET_ID) throw new Error('Restore must target a separately confirmed empty drill database.');
  if (!env.LENOG_LAUNCH_ID || !env.BACKUP_OBJECT_KEY?.startsWith(`lenog/${env.LENOG_LAUNCH_ID}/`)
      || !env.BACKUP_S3_BUCKET || !/^[a-fA-F0-9]{64}$/.test(env.BACKUP_ENCRYPTION_KEY || '')) throw new Error('Backup object, storage and encryption settings are required.');
  const s3 = remote || new S3Client({ region: env.BACKUP_S3_REGION || 'us-east-1', endpoint: env.BACKUP_S3_ENDPOINT || undefined,
    forcePathStyle: Boolean(env.BACKUP_S3_ENDPOINT), credentials: env.BACKUP_S3_ACCESS_KEY_ID
      ? { accessKeyId: env.BACKUP_S3_ACCESS_KEY_ID, secretAccessKey: env.BACKUP_S3_SECRET_ACCESS_KEY } : undefined });
  const download = async key => Buffer.from(await (await s3.send(new GetObjectCommand({ Bucket: env.BACKUP_S3_BUCKET, Key: key }))).Body.transformToByteArray());
  const manifest = JSON.parse((await download(`${env.BACKUP_OBJECT_KEY}.json`)).toString());
  const encrypted = await download(env.BACKUP_OBJECT_KEY);
  if (manifest.objectKey !== env.BACKUP_OBJECT_KEY || manifest.targetId !== sourceIdentity
      || createHash('sha256').update(encrypted).digest('hex') !== manifest.sha256
      || encrypted.length !== manifest.bytes || encrypted.subarray(0, 8).toString() !== 'LNGBK001'
      || tables.some(table => !Number.isSafeInteger(manifest.tableCounts?.[table]) || manifest.tableCounts[table] < 0)) {
    throw new Error('Backup manifest or archive verification failed. No restore attempted.');
  }
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(env.BACKUP_ENCRYPTION_KEY, 'hex'), encrypted.subarray(8, 20));
  decipher.setAuthTag(encrypted.subarray(20, 36));
  const archive = Buffer.concat([decipher.update(encrypted.subarray(36)), decipher.final()]);
  const pool = new pg.Pool({ connectionString: env.RESTORE_DATABASE_URL, max: 1, connectionTimeoutMillis: 10000 });
  let directory;
  try {
    const occupied = await pool.query(`SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'
      AND n.nspname NOT LIKE 'pg_temp%' AND c.relkind IN ('r','p','v','m','S','f')
      UNION ALL SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname NOT IN ('pg_catalog','information_schema') LIMIT 1`);
    if (occupied.rowCount) throw new Error('Drill database is not empty. Nothing overwritten.');
    directory = await mkdtemp(join(tmpdir(), 'lenog-restore-drill-'));
    const path = join(directory, 'verified.dump');
    await writeFile(path, archive, { flag: 'wx', mode: 0o600 });
    const connection = new URL(env.RESTORE_DATABASE_URL);
    const restoreEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('PG') && !/DATABASE_URL|PASSWORD|SECRET|TOKEN|KEY/.test(key)));
    Object.assign(restoreEnv, { PGHOST: connection.hostname, PGPORT: connection.port || '5432',
      PGDATABASE: decodeURIComponent(connection.pathname.slice(1)), PGUSER: decodeURIComponent(connection.username),
      PGPASSWORD: decodeURIComponent(connection.password), PGCONNECT_TIMEOUT: '10' });
    const allowed = { sslmode: 'PGSSLMODE', sslrootcert: 'PGSSLROOTCERT', sslcert: 'PGSSLCERT', sslkey: 'PGSSLKEY', channel_binding: 'PGCHANNELBINDING' };
    for (const [name, value] of connection.searchParams) {
      if (!allowed[name]) throw new Error('Unsupported restore connection option.');
      restoreEnv[allowed[name]] = value;
    }
    await new Promise((resolve, reject) => {
      const child = spawn('pg_restore', ['--single-transaction', '--no-owner', '--no-privileges', '--exit-on-error', '--dbname', restoreEnv.PGDATABASE, path], { env: restoreEnv, stdio: ['ignore', 'ignore', 'pipe'] });
      child.stderr.resume();
      const timer = setTimeout(() => child.kill('SIGKILL'), 30 * 60000);
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error('Drill restore failed; existing production data was not modified.')); });
    });
    for (const table of tables) {
      const { rows } = await pool.query(`SELECT count(*) AS n FROM public.${table}`);
      if (Number(rows[0].n) !== manifest.tableCounts[table]) throw new Error('Restored row counts do not match the backup snapshot.');
    }
    return { restored: true, sourceTargetId: sourceIdentity, drillTargetId: restoreIdentity,
      tableCounts: manifest.tableCounts, archiveChecksumVerified: true, productionModified: false };
  } finally {
    await pool.end();
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv.includes('--execute')) {
    console.log(JSON.stringify({ mode: 'offline-plan', drillTargetId: targetId(process.env.RESTORE_DATABASE_URL), connected: false }));
  } else {
    try { console.log(JSON.stringify(await restoreDrill())); }
    catch (error) { console.error('Restore drill failed:', error.code || error.message); process.exitCode = 1; }
  }
}
