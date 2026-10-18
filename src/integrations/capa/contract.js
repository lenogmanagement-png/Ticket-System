import { readFileSync } from 'node:fs';

export const opsSchema = JSON.parse(readFileSync(new URL('./ops-contract.schema.json', import.meta.url), 'utf8'));
export class CapaError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
export const disconnected = () => new CapaError(503, 'CAPA_NOT_CONNECTED', 'OPS CAPA Integration Not Connected');
const invalidQuery = () => new CapaError(400, 'CAPA_INVALID_QUERY', 'Check the CAPA filters, date range, and page values.');
const invalidResponse = () => new CapaError(502, 'CAPA_INVALID_RESPONSE', 'OPS returned an unexpected CAPA response. Try again later.');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const whole = (value, min, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= min && value <= max;

export function capaId(value) {
  if (typeof value !== 'string' || !/^[1-9]\d{0,9}$/.test(value) || Number(value) > 2147483647) throw invalidQuery();
  return value;
}
export function capaQuery(input = new URLSearchParams()) {
  const result = new URLSearchParams();
  for (const [key, original] of input) {
    const rule = opsSchema.$defs.ListQuery.properties[key];
    if (!Object.hasOwn(opsSchema.$defs.ListQuery.properties, key) || result.has(key) || typeof original !== 'string') throw invalidQuery();
    const value = rule['x-trim'] ? original.trim() : original;
    if ((rule.pattern && !new RegExp(rule.pattern).test(value)) || (rule.enum && !rule.enum.includes(value))
        || (rule.minLength && value.length < rule.minLength) || (rule.maxLength && value.length > rule.maxLength)) throw invalidQuery();
    if (rule.format === 'date') {
      const date = new Date(`${value}T00:00:00Z`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) throw invalidQuery();
    }
    result.set(key, value);
  }
  if (result.has('dateIssuedFrom') && result.has('dateIssuedTo') && result.get('dateIssuedFrom') > result.get('dateIssuedTo')) throw invalidQuery();
  if (!result.has('page')) result.set('page', '1');
  if (!result.has('pageSize')) result.set('pageSize', '25');
  return result;
}

function record(value) {
  if (!object(value)) throw invalidResponse();
  const result = {};
  for (const [key, rule] of Object.entries(opsSchema.$defs.CapaReport.properties)) {
    if (!Object.hasOwn(value, key)) throw invalidResponse();
    const field = value[key];
    // The OPS contract explicitly preserves unvalidated legacy action JSON.
    // Pass it through unchanged; the UI renders irregular entries safely.
    if (!['correctiveActions', 'preventiveActions'].includes(key)) {
      const types = Array.isArray(rule.type) ? rule.type : [rule.type];
      if (!types.some(type => type === 'null' ? field === null : type === 'integer' ? Number.isSafeInteger(field)
        : typeof field === type)) throw invalidResponse();
    }
    result[key] = field;
  }
  if (!whole(result.id, 1, 2147483647)) throw invalidResponse();
  return result;
}
export function capaResponse(body, query, id) {
  if (!object(body) || !object(body.capabilities)) throw invalidResponse();
  const capabilities = {};
  for (const [key, rule] of Object.entries(opsSchema.$defs.Capabilities.properties)) {
    if (body.capabilities[key] !== rule.const) throw invalidResponse();
    capabilities[key] = rule.const;
  }
  if (id) {
    const data = record(body.data);
    if (data.id !== Number(id)) throw invalidResponse();
    return { data, capabilities };
  }
  const p = body.pagination;
  if (!object(p) || !whole(p.page, 1, 100000) || !whole(p.pageSize, 1, 100)
      || !whole(p.total, 0) || !whole(p.totalPages, 0)
      || p.page !== Number(query.get('page')) || p.pageSize !== Number(query.get('pageSize'))
      || p.totalPages !== Math.ceil(p.total / p.pageSize)
      || !Array.isArray(body.data) || body.data.length > p.pageSize || body.data.length > p.total) throw invalidResponse();
  const data = body.data.map(record);
  if (new Set(data.map(row => row.id)).size !== data.length) throw invalidResponse();
  return { data, pagination: { page: p.page, pageSize: p.pageSize, total: p.total, totalPages: p.totalPages }, capabilities };
}
