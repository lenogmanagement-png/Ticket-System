import { createHash } from 'node:crypto';

// Identity excludes passwords so credentials can rotate without reinitialization.
export function targetId(raw) {
  if (!raw) throw new Error('An explicit PostgreSQL connection URL is required.');
  let url;
  try { url = new URL(raw); } catch { throw new Error('Invalid PostgreSQL connection URL.'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.pathname.slice(1)) {
    throw new Error('An explicit PostgreSQL host and database are required.');
  }
  // Schema selection is not a substitute for a fresh database.
  if (url.searchParams.has('options')) throw new Error('Connection options are not allowed for fresh launch targets.');
  return createHash('sha256').update(JSON.stringify({ host: url.hostname, port: url.port || '5432',
    database: decodeURIComponent(url.pathname.slice(1)) })).digest('hex');
}
