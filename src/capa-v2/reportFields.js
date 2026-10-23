import { CapaError } from '../capa/errors.js';
export const REPORT_FIELDS = {
  sourceOfProblem: ['Source of Problem', 'text', 300],
  errorDetectedBy: ['Error Detected By', 'text', 200],
  namesInvolved: ['Name Involved', 'textarea', 2000],
  occurrenceDate: ['Date of Occurrence', 'date'],
  identifiedBy: ['Problem Identified By', 'text', 200],
  identificationDate: ['Identification Date', 'date'],
  eventType: ['Event Type', 'text', 200],
  impact: ['Impact', 'textarea', 5000],
  executiveSummary: ['Executive Summary / Background and actions taken', 'textarea', 10000],
  issueSummary: ['Issue Summary / Identified issues', 'textarea', 5000],
  preventiveRequired: ['Whether Preventive Action Is Required', 'select'],
};
const invalid = message => { throw new CapaError(400, 'CAPA_REPORT_FIELDS_INVALID', message); };
export function validateReportFields(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('Official report details must be an object.');
  for (const key of Object.keys(value)) if (!Object.hasOwn(REPORT_FIELDS, key)) invalid('Unknown official report field.');
  const result = {};
  for (const [key,[label,type,max]] of Object.entries(REPORT_FIELDS)) {
    const entry = value[key] ?? '';
    if (typeof entry !== 'string') invalid(`${label} must be text.`);
    const text = entry.trim();
    if (type === 'date' && text && (!/^\d{4}-\d{2}-\d{2}$/.test(text) || !Number.isFinite(Date.parse(text)) || new Date(text).toISOString().slice(0,10) !== text)) invalid(`${label} must be a valid date.`);
    if (type === 'select' && !['','YES','NO'].includes(text)) invalid('Choose YES, NO or Not recorded for Preventive Action.');
    if (max && text.length > max) invalid(`${label} must contain at most ${max} characters.`);
    result[key] = text;
  }
  return result;
}
export function parseReportFields(value) {
  try { return validateReportFields(JSON.parse(value)); } catch { return {}; }
}
export async function reportDetailsReady(db) {
  try {
    await db.prepare('SELECT capa_id, fields_json FROM capa_v2_report_details LIMIT 0').all();
    await db.prepare('SELECT action_id, action_type FROM capa_v2_action_types LIMIT 0').all();
    await db.prepare('SELECT capa_id, record_version, issued_by, issued_at, issue_event, template_document, pdf_base64 FROM capa_v2_issued_reports LIMIT 0').all();
    return true;
  } catch { return false; }
}
