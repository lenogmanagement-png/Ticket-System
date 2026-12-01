// Read-only ticket intake for an automated development triage client.
//
// Authentication is a shared bearer key held in a Replit Secret, never a staff
// session. The router is mounted before session and Portal middleware, so it
// never creates sessions, sets cookies or starts SSO. No CORS headers are sent,
// so browsers on other origins cannot read responses. Only GET is served.
import { createHash, timingSafeEqual } from 'node:crypto';
import { Router } from '../asyncRouter.js';
import db from '../runtimeDb.js';
import { ACTIVE_TICKETS } from '../ticketRetention.js';
import { STATUSES } from '../workflow.js';
import { ticketId } from '../requestValidation.js';

export const MIN_KEY_LENGTH = 32;
export const OPEN_STATUSES = ['New', 'Acknowledged', 'In Progress'];
// Issue categories that describe software work rather than operations issues.
export const DEVELOPMENT_CATEGORIES = ['Bug Fix', 'System Failure', 'IT/Connectivity Issue', 'Improvement Opportunity'];
// Tickets without a specific system cannot be routed to a repository.
const UNROUTABLE_SYSTEMS = ['general-it'];
const UNROUTABLE_NAMES = ['other / general it'];

// Stable routing codes. Published databases do not receive seed rows, so a
// category created in the Admin screen may carry a random id; fall back to its
// name or its abbreviation so automated routing does not depend on the id.
export const SYSTEM_CODES = ['los', 'fms', 'crm', 'hse', 'hr', 'odos', 'tms', 'project-hub', 'general-it'];
const CODE_BY_NAME = {
  'lenog operating system': 'los', 'lenog operating system (los)': 'los',
  'fms management system': 'fms', 'crm management system': 'crm', 'hse management system': 'hse',
  'hr management system': 'hr', 'operations system (odos)': 'odos', 'operations system': 'odos',
  'ticket management system (tms)': 'tms', 'ticket management system': 'tms',
  'project hub': 'project-hub', 'other / general it': 'general-it',
};
export function systemCode(id, name) {
  if (SYSTEM_CODES.includes(id)) return id;
  const normalized = String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (CODE_BY_NAME[normalized]) return CODE_BY_NAME[normalized];
  const abbreviation = /\(([a-z]{2,6})\)/.exec(normalized)?.[1] || /^([a-z]{2,6})\b/.exec(normalized)?.[1];
  const alias = { ph: 'project-hub', os: 'odos' }[abbreviation] || abbreviation;
  return SYSTEM_CODES.includes(alias) ? alias : null;
}
const MAX_COMMENTS = 20;

const digest = value => createHash('sha256').update(value, 'utf8').digest();

export function configuredKeys(env = process.env) {
  const keys = [];
  for (const name of ['TICKET_INTAKE_API_KEY', 'TICKET_INTAKE_API_KEY_NEXT']) {
    const value = (env[name] || '').trim();
    if (!value) continue;
    if (value.length < MIN_KEY_LENGTH) {
      console.error(JSON.stringify({ event: 'TICKET_INTAKE_KEY_REJECTED', secret: name, reason: `shorter than ${MIN_KEY_LENGTH} characters` }));
      continue;
    }
    keys.push(digest(value));
  }
  return keys;
}

// Hash both sides so comparison time depends on neither key length nor content,
// and check every configured key so timing does not reveal which slot matched.
export function keyMatches(provided, keys) {
  if (typeof provided !== 'string' || !provided) return false;
  const candidate = digest(provided);
  let matched = false;
  for (const key of keys) matched = timingSafeEqual(candidate, key) || matched;
  return matched;
}

const isoTime = value => {
  if (!value) return null;
  const text = String(value instanceof Date ? value.toISOString() : value);
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text) ? `${text.replace(' ', 'T')}Z` : text;
};

const badRequest = message => Object.assign(new Error(message), { status: 400 });

function list(value, name) {
  const values = value === undefined ? [] : Array.isArray(value) ? value : [value];
  if (values.length > 20 || values.some(item => typeof item !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(item))) {
    throw badRequest(`Invalid ${name} value.`);
  }
  return [...new Set(values)];
}

function parseQuery(query) {
  const statusValue = query.status === undefined ? 'open' : query.status;
  if (typeof statusValue !== 'string') throw badRequest('Invalid status value.');
  const statuses = statusValue === 'open' ? OPEN_STATUSES : statusValue === 'all' ? STATUSES : [statusValue];
  if (!statuses.every(status => STATUSES.includes(status))) throw badRequest('Status must be open, all or a ticket status name.');
  const scope = query.scope === undefined ? 'development' : query.scope;
  if (!['development', 'all'].includes(scope)) throw badRequest('Scope must be development or all.');
  const systems = list(query.system, 'system');
  let updatedSince = null;
  if (query.updated_since !== undefined) {
    const parsed = typeof query.updated_since === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(query.updated_since)
      ? new Date(query.updated_since) : null;
    if (!parsed || Number.isNaN(parsed.getTime())) throw badRequest('updated_since must be an ISO 8601 time with a timezone, for example 2026-12-01T00:00:00Z.');
    updatedSince = parsed.toISOString().slice(0, 19).replace('T', ' ');
  }
  const limit = query.limit === undefined ? 100 : Number(query.limit);
  if (typeof query.limit === 'object' || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw badRequest('limit must be between 1 and 200.');
  const afterId = query.after_id === undefined ? 0 : Number(query.after_id);
  if (typeof query.after_id === 'object' || !Number.isSafeInteger(afterId) || afterId < 0) throw badRequest('after_id must be a non-negative integer.');
  return { statuses, scope, systems, updatedSince, limit, afterId };
}

const placeholders = values => values.map(() => '?').join(', ');

export function createIntakeRouter({ env = process.env } = {}) {
  const keys = configuredKeys(env);
  const router = Router();

  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    // Disabled unless a valid key is configured: behave as an unknown route.
    if (!keys.length) return res.status(404).json({ error: 'Not found.' });
    if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(405).set('Allow', 'GET').json({ error: 'Method not allowed.' });
    const match = /^Bearer[ ]+(\S+)[ ]*$/.exec(req.get('authorization') || '');
    if (!keyMatches(match?.[1], keys)) {
      console.warn(JSON.stringify({ event: 'TICKET_INTAKE_DENIED', path: req.path }));
      return res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'A valid intake key is required.' });
    }
    next();
  });
  router.param('id', ticketId);

  router.get('/tickets', async (req, res) => {
    const filters = parseQuery(req.query);
    const routing = db.routingAvailable;
    if (filters.systems.length && !routing) {
      throw Object.assign(new Error('System categories are not set up on this database, so the system filter is unavailable.'), { code: 'SYSTEM_CATEGORY_SCHEMA_REQUIRED' });
    }
    const clauses = [ACTIVE_TICKETS, `t.status IN (${placeholders(filters.statuses)})`, 't.id > ?'];
    const params = [...filters.statuses, filters.afterId];
    if (filters.systems.length) {
      clauses.push(`t.system_category_id IN (${placeholders(filters.systems)})`);
      params.push(...filters.systems);
    }
    if (filters.scope === 'development') {
      clauses.push(`t.category IN (${placeholders(DEVELOPMENT_CATEGORIES)})`);
      params.push(...DEVELOPMENT_CATEGORIES);
      if (routing) {
        clauses.push(`t.system_category_id IS NOT NULL AND t.system_category_id NOT IN (${placeholders(UNROUTABLE_SYSTEMS)})
          AND LOWER(sc.name) NOT IN (${placeholders(UNROUTABLE_NAMES)})`);
        params.push(...UNROUTABLE_SYSTEMS, ...UNROUTABLE_NAMES);
      }
    }
    if (filters.updatedSince) {
      clauses.push('t.updated_at > ?');
      params.push(filters.updatedSince);
    }
    const rows = await db.prepare(`
      SELECT t.id, t.title, t.description, t.status, t.category, t.priority, t.department, t.location,
             t.created_at, t.updated_at,
             ${routing ? 'sc.id' : 'NULL'} AS system_id, ${routing ? 'sc.name' : 'NULL'} AS system_name,
             c.name AS requester_name, a.name AS assigned_name,
             att.name AS attachment_name, att.mime_type AS attachment_mime_type, att.size AS attachment_size
      FROM tickets t
      ${routing ? 'LEFT JOIN system_categories sc ON sc.id = t.system_category_id' : ''}
      JOIN users c ON c.id = t.created_by
      LEFT JOIN users a ON a.id = t.assigned_to
      LEFT JOIN ticket_attachments att ON att.ticket_id = t.id
      WHERE ${clauses.join(' AND ')}
      ORDER BY t.id
      LIMIT ?`).all(...params, filters.limit + 1);
    const more = rows.length > filters.limit;
    const page = more ? rows.slice(0, filters.limit) : rows;

    const comments = new Map(page.map(row => [Number(row.id), []]));
    if (page.length) {
      const ids = page.map(row => Number(row.id));
      const commentRows = await db.prepare(`
        SELECT cm.ticket_id, cm.body, cm.created_at, u.name AS author_name
        FROM ticket_comments cm JOIN users u ON u.id = cm.author_id
        WHERE cm.ticket_id IN (${placeholders(ids)})
        ORDER BY cm.ticket_id, cm.id DESC`).all(...ids);
      for (const row of commentRows) {
        const bucket = comments.get(Number(row.ticket_id));
        if (bucket.length < MAX_COMMENTS) bucket.push({ author: row.author_name, body: row.body, created_at: isoTime(row.created_at) });
      }
    }

    const origin = `${req.protocol}://${req.get('host')}`;
    const tickets = page.map(row => {
      const id = Number(row.id);
      return {
        id,
        url: `${origin}/?view=tickets&ticket_id=${id}`,
        title: row.title,
        description: row.description,
        system: row.system_id ? { id: row.system_id, code: systemCode(row.system_id, row.system_name), name: row.system_name } : null,
        category: row.category,
        priority: row.priority,
        department: row.department ?? null,
        location: row.location ?? null,
        status: row.status,
        requester: { name: row.requester_name },
        assigned_to: row.assigned_name ? { name: row.assigned_name } : null,
        created_at: isoTime(row.created_at),
        updated_at: isoTime(row.updated_at),
        attachment: row.attachment_name == null ? null : {
          name: row.attachment_name, mime_type: row.attachment_mime_type, size: Number(row.attachment_size),
          download: `/api/intake/tickets/${id}/attachment`,
        },
        // Oldest first, keeping the most recent comments when capped.
        comments: comments.get(id).reverse(),
      };
    });
    console.log(JSON.stringify({ event: 'TICKET_INTAKE_LISTED', count: tickets.length, scope: filters.scope }));
    res.json({
      generated_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      routing_available: routing,
      scope: filters.scope,
      count: tickets.length,
      next_after_id: more ? tickets.at(-1).id : null,
      tickets,
    });
  });

  router.get('/tickets/:id/attachment', async (req, res) => {
    const attachment = await db.prepare(`
      SELECT att.name, att.mime_type, att.data FROM tickets t
      JOIN ticket_attachments att ON att.ticket_id = t.id
      WHERE t.id = ? AND ${ACTIVE_TICKETS} AND t.status IN (${placeholders(OPEN_STATUSES)})`).get(Number(req.params.id), ...OPEN_STATUSES);
    if (!attachment) return res.status(404).json({ error: 'Attachment not found.' });
    res.set({
      'Content-Type': attachment.mime_type,
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(attachment.name).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())}`,
      'Content-Security-Policy': "default-src 'none'; sandbox",
    });
    res.send(attachment.data);
  });

  // Unknown intake paths, including other methods on known paths, stay closed.
  router.use((_req, res) => res.status(404).json({ error: 'Not found.' }));
  return router;
}
