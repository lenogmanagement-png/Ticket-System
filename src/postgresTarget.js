import { targetId } from './launchTarget.js';

export function postgresTarget(env, production) {
  const mode = env.LENOG_DATABASE_URL ? 'custom' : 'replit-managed';
  const connectionString = env.LENOG_DATABASE_URL || env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('PostgreSQL connection is missing. Enable the Replit production database in Publishing; DATABASE_URL is supplied by Replit.');
  }
  let url;
  try { url = new URL(connectionString); } catch {
    throw new Error('Invalid PostgreSQL connection configuration.');
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.pathname.slice(1)) {
    throw new Error('A valid PostgreSQL host and database are required.');
  }
  if (mode === 'custom') {
    targetId(connectionString);
    if (production && !env.LENOG_LAUNCH_ID) {
      throw new Error('Custom production databases require LENOG_LAUNCH_ID. Replit-managed databases do not.');
    }
    if (production && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
        && url.searchParams.get('sslmode') !== 'verify-full') {
      throw new Error('Remote custom PostgreSQL requires sslmode=verify-full and a trusted provider certificate.');
    }
  }
  // Managed connections use the platform-supplied TLS configuration unchanged.
  return { mode, connectionString };
}

export function protectManagedRecords(sql) {
  // These commands are never needed by web requests. Retention remains enforced
  // even if a managed Publish transfers tables without custom database triggers.
  const statement = sql.replace(/'(?:''|[^'])*'|--[^\n]*|\/\*[\s\S]*?\*\//g, ' ');
  if (/\b(?:TRUNCATE|DROP|ALTER|CREATE)\b/i.test(statement)
      || /\bDELETE\s+FROM\s+(?:"?public"?\s*\.\s*)?"?(?:tickets|ticket_events|ticket_comments|ticket_attachments|submission_receipts)"?(?=\s|;|$)/i.test(statement)) {
    const error = new Error('Ticket records are retained; destructive database commands are not allowed from the web application.');
    error.code = 'TICKET_RETENTION';
    throw error;
  }
}
