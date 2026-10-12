export const UTC_NOW = "to_char(timezone('UTC', CURRENT_TIMESTAMP), 'YYYY-MM-DD HH24:MI:SS')";

// Compatibility for the small SQLite SQL subset used by existing ticket routes.
// Values remain bound parameters, never interpolated into SQL.
export function postgresSql(sql) {
  const normalized = sql
    .replace(/datetime\('now'\)/gi, UTC_NOW)
    .replace(/\bIFNULL\s*\(/gi, 'COALESCE(')
    .replace(/(\b[\w.]+)\s*=\s*\?\s+COLLATE NOCASE/gi, 'LOWER($1) = LOWER(?)')
    .replace(/\bLIKE\b/gi, 'ILIKE');
  let index = 0;
  // Do not substitute question marks in quoted SQL strings or identifiers.
  return normalized.replace(/'(?:''|[^'])*'|"(?:\"\"|[^"])*"|\?/g, token =>
    token === '?' ? `$${++index}` : token);
}
