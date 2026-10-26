import { CapaError } from '../capa/errors.js';
export const unnumbered = value => String(value || '').startsWith('DRAFT-');
export function numberKey(value) {
  const match = String(value || '').match(/^(?:CAPA-(?:V2-)?)?(\d+)$/);
  return match ? match[1].replace(/^0+(?=\d)/, '') : null;
}
export function manualNumber(value, required = false) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new CapaError(400, 'CAPA_NUMBER_REQUIRED', 'Enter a CAPA Number before final submission.');
    return null;
  }
  if (typeof value !== 'string' || !/^\d{1,9}$/.test(value) || !/[1-9]/.test(value))
    throw new CapaError(400, 'CAPA_NUMBER_INVALID', 'CAPA Number must contain 1–9 digits and start from 001.');
  return `CAPA-${value.replace(/^0+(?=\d)/, '').padStart(3, '0')}`;
}
export async function checkNumber(db, number, excludeId) {
  const key = numberKey(number);
  if (!key) return;
  const records = await db.prepare('SELECT id,capa_no FROM capa_v2_records').all();
  if (records.some(record => record.id !== excludeId && numberKey(record.capa_no) === key))
    throw new CapaError(409, 'CAPA_NUMBER_CONFLICT', `${number} is already used by an existing CAPA record. Choose a different number; historical references are retained.`);
}
