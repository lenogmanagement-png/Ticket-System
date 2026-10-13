export function objectBody(req, res, next) {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    return res.status(400).json({ error: 'Provide an object with the requested fields.' });
  }
  next();
}

export function ticketId(req, res, next, value) {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    return res.status(400).json({ error: 'Invalid record ID.' });
  }
  next();
}

export function pagination(query, pageKey = 'page') {
  for (const key of [pageKey, 'limit']) {
    if (query[key] !== undefined && (typeof query[key] !== 'string' || !/^[1-9]\d*$/.test(query[key]))) {
      throw Object.assign(new Error('Pagination values must be positive integers.'), { status: 400 });
    }
  }
  const page = query[pageKey] === undefined ? 1 : Number(query[pageKey]);
  const limit = query.limit === undefined ? 50 : Number(query.limit);
  if (!Number.isSafeInteger(page) || page < 1 || page > 1000000
      || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw Object.assign(new Error('Page must be positive and limit must be between 1 and 100.'), { status: 400 });
  }
  return { page, limit, offset: (page - 1) * limit };
}

// A saved page number can exceed the new result set after a filter or scope
// change. Return a real page instead of making retained tickets look missing.
export function resultPagination(requested, total) {
  const pages = Math.max(1, Math.ceil(total / requested.limit));
  const page = Math.min(requested.page, pages);
  return { page, limit: requested.limit, total, pages, offset: (page - 1) * requested.limit };
}

export function queryText(value, name, max = 200) {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.length > max) {
    throw Object.assign(new Error(`${name} must be text of at most ${max} characters.`), { status: 400 });
  }
  return value.trim();
}

export function dateFilter(value, name) {
  const text = queryText(value, name, 10);
  if (text && (!/^\d{4}-\d{2}-\d{2}$/.test(text)
      || !Number.isFinite(Date.parse(text)) || new Date(text).toISOString().slice(0, 10) !== text)) {
    throw Object.assign(new Error(`${name} must be a valid YYYY-MM-DD date.`), { status: 400 });
  }
  return text;
}
