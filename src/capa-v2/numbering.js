import { CapaError } from '../capa/errors.js';
export const unnumbered = value => String(value || '').startsWith('DRAFT-');
export const numericSeries = value => /^\d+$/.test(String(value || ''));
const digits = value => value.replace(/^0+(?=\d)/, '');
export function numberKey(value) {
  const text = String(value || '');
  if (numericSeries(text)) return `official:${digits(text)}`;
  const match = text.match(/^CAPA-(?:V2-)?(\d+)$/);
  return match ? `historical:${digits(match[1])}` : null;
}
export function manualNumber(value, required = false) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new CapaError(400, 'CAPA_NUMBER_REQUIRED', 'Enter a CAPA Number before final submission.');
    return null;
  }
  if (typeof value !== 'string' || !/^\d{1,9}$/.test(value) || !/[1-9]/.test(value))
    throw new CapaError(400, 'CAPA_NUMBER_INVALID', 'CAPA Number must contain 1–9 digits and start from 001. It is displayed with at least three digits.');
  return digits(value).padStart(3, '0');
}
export async function nextNumber(db) {
  const records = await db.prepare('SELECT capa_no FROM capa_v2_records').all();
  const next = records.reduce((highest, record) => numericSeries(record.capa_no) ? Math.max(highest, Number(record.capa_no)) : highest, 0) + 1;
  if (next > 999999999) throw new CapaError(409, 'CAPA_NUMBER_SERIES_EXHAUSTED', 'The numeric CAPA series has reached its maximum number.');
  return String(next).padStart(3, '0');
}
export async function checkNumber(db, number, excludeId) {
  const key = numberKey(number);
  if (!key) return;
  const records = await db.prepare('SELECT id,capa_no FROM capa_v2_records').all();
  if (records.some(record => record.id !== excludeId && numberKey(record.capa_no) === key))
    throw new CapaError(409, 'CAPA_NUMBER_CONFLICT', `${number} is already used in the ${numericSeries(number) ? 'official numeric' : 'historical'} CAPA series. Choose a different number.`);
}
