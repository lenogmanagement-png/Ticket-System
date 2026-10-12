import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, createCipheriv, randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { targetId } from '../src/launchTarget.js';

function command(binary, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { env, stdio: ['ignore', 'ignore', 'pipe'] });
    // Consume stderr but never expose credentials/provider diagnostics in logs.
    child.stderr.resume();
    const timeout = setTimeout(() => child.kill('SIGKILL'), 30 * 60 * 1000);
    child.once('error', error => { clearTimeout(timeout); reject(error); });
    child.once('exit', code => { clearTimeout(timeout); code === 0 ? resolve() : reject(new Error('Backup command failed')); });
  });
}
export async function backupOnce(env = process.env, remote) {
  const url = env.LENOG_DATABASE_URL;
  const identity = targetId(url);
  if (!env.LENOG_LAUNCH_ID || !env.BACKUP_S3_BUCKET || !/^[a-fA-F0-9]{64}$/.test(env.BACKUP_ENCRYPTION_KEY || '')) {
    throw new Error('Backup requires launch identity, external S3 bucket and a 32-byte hex encryption key.');
  }
  const connection = new URL(url);
  const dumpEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('PG')
    && !/DATABASE_URL|PASSWORD|SECRET|TOKEN|KEY/.test(key)));
  Object.assign(dumpEnv, { PGHOST: connection.hostname, PGPORT: connection.port || '5432',
    PGDATABASE: decodeURIComponent(connection.pathname.slice(1)), PGUSER: decodeURIComponent(connection.username),
    PGPASSWORD: decodeURIComponent(connection.password), PGCONNECT_TIMEOUT: '10',
    PGOPTIONS: '-c default_transaction_read_only=on -c search_path=public' });
  const allowed = { sslmode: 'PGSSLMODE', sslrootcert: 'PGSSLROOTCERT', sslcert: 'PGSSLCERT', sslkey: 'PGSSLKEY', channel_binding: 'PGCHANNELBINDING' };
  for (const [name, value] of connection.searchParams) {
    if (!allowed[name]) throw new Error('Unsupported backup connection option.');
    dumpEnv[allowed[name]] = value;
  }
  const pool = new pg.Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 10000 });
  let client;
  let directory;
  try {
    client = await pool.connect();
    const { rows } = await client.query('SELECT launch_id, target_id FROM public.lenog_launch WHERE singleton');
    if (rows[0]?.launch_id !== env.LENOG_LAUNCH_ID || rows[0]?.target_id !== identity) throw new Error('Backup target identity mismatch.');
    const lock = await client.query("SELECT pg_try_advisory_lock(hashtext('lenog-automatic-backup')) AS acquired");
    if (!lock.rows[0].acquired) return { skipped: true };
    directory = await mkdtemp(join(tmpdir(), 'lenog-backup-'));
    const archive = join(directory, 'database.dump');
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const { rows: snapshots } = await client.query('SELECT pg_export_snapshot() AS snapshot');
    const tableCounts = {};
    for (const table of ['users', 'tickets', 'ticket_events', 'ticket_comments', 'ticket_attachments', 'sso_identities', 'sessions', 'audit_history', 'lenog_launch', 'backup_runs', 'submission_receipts', 'login_attempts']) {
      const result = await client.query(`SELECT count(*) AS n FROM public.${table}`);
      tableCounts[table] = Number(result.rows[0].n);
    }
    await command('pg_dump', ['--format=custom', '--no-owner', '--no-privileges', '--lock-wait-timeout=10s', '--snapshot', snapshots[0].snapshot, '--file', archive], dumpEnv);
    await client.query('COMMIT');
    await command('pg_restore', ['--list', archive], dumpEnv);
    const plaintext = await readFile(archive);
    if (!plaintext.length) throw new Error('Empty backup refused.');
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', Buffer.from(env.BACKUP_ENCRYPTION_KEY, 'hex'), nonce);
    // Versioned format: ASCII LNGBK001, 12-byte nonce, 16-byte tag, ciphertext.
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const body = Buffer.concat([Buffer.from('LNGBK001'), nonce, cipher.getAuthTag(), ciphertext]);
    const digest = createHash('sha256').update(body).digest('hex');
    const key = `lenog/${env.LENOG_LAUNCH_ID}/${new Date().toISOString().replaceAll(':', '-')}-${randomUUID()}.dump.aes`;
    const s3 = remote || new S3Client({ region: env.BACKUP_S3_REGION || 'us-east-1',
      endpoint: env.BACKUP_S3_ENDPOINT || undefined, forcePathStyle: Boolean(env.BACKUP_S3_ENDPOINT),
      credentials: env.BACKUP_S3_ACCESS_KEY_ID ? { accessKeyId: env.BACKUP_S3_ACCESS_KEY_ID,
        secretAccessKey: env.BACKUP_S3_SECRET_ACCESS_KEY } : undefined });
    await s3.send(new PutObjectCommand({ Bucket: env.BACKUP_S3_BUCKET, Key: key, Body: body,
      ContentType: 'application/octet-stream', Metadata: { sha256: digest, 'target-id': identity } }));
    // Download and hash remote bytes; metadata alone is not verification.
    const stored = await s3.send(new GetObjectCommand({ Bucket: env.BACKUP_S3_BUCKET, Key: key }));
    const downloaded = await stored.Body.transformToByteArray();
    if (createHash('sha256').update(downloaded).digest('hex') !== digest) throw new Error('Remote backup checksum mismatch.');
    const manifest = { objectKey: key, sha256: digest, bytes: body.length, targetId: identity,
      encryption: 'AES-256-GCM', verifiedAt: new Date().toISOString(), tableCounts };
    await s3.send(new PutObjectCommand({ Bucket: env.BACKUP_S3_BUCKET, Key: `${key}.json`,
      Body: JSON.stringify(manifest), ContentType: 'application/json' }));
    await client.query('INSERT INTO public.backup_runs(object_key, sha256, bytes) VALUES ($1,$2,$3)', [key, digest, body.length]);
    return manifest;
  } finally {
    if (client) {
      await client.query('ROLLBACK').catch(() => {});
      await client.query("SELECT pg_advisory_unlock(hashtext('lenog-automatic-backup'))").catch(() => {});
      client.release();
    }
    await pool.end();
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const once = process.argv.includes('--once');
  const interval = Number(process.env.BACKUP_INTERVAL_MINUTES || 60);
  if (!Number.isFinite(interval) || interval < 5 || interval > 1440) throw new Error('Backup interval must be 5–1440 minutes.');
  const run = async () => {
    try { console.log(JSON.stringify(await backupOnce())); return true; }
    catch (error) { console.error('Automatic backup failed:', error.code || error.name); return false; }
  };
  if (once) { if (!await run()) process.exitCode = 1; }
  else {
    // Separate always-on/scheduled worker: survives web scaling and republishing.
    const cycle = async () => { await run(); setTimeout(cycle, interval * 60000); };
    await cycle();
  }
}
