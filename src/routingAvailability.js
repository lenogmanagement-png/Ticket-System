// Only failures of optional routing configuration enable Admin Triage.
// Connection failures and failures on core ticket/auth tables remain errors.
export function routingConfigurationUnavailable(error) {
  const cause = error?.cause || error;
  return ['42P01', '42703', '42501', 'SQLITE_ERROR'].includes(cause?.code)
    && /\b(system_categories|system_category_events|ticketing_scope)\b/i.test(cause.message || '');
}

export async function submissionRoutingAvailable(db) {
  if (!db.routingAvailable) return false;
  try {
    return Boolean(await db.prepare('SELECT id FROM system_categories WHERE active = 1 LIMIT 1').get());
  } catch (error) {
    if (routingConfigurationUnavailable(error)) return false;
    throw error;
  }
}
