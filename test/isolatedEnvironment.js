// All test processes start without deployment, database, identity, or backup
// credentials. Each integration fixture then supplies its own temporary target.
export function isolatedTestEnvironment(source = process.env) {
  const env = Object.fromEntries(Object.entries(source).filter(([key]) =>
    !/^(?:CAPA_|DEV_|TICKETING_DEV_|DATABASE_|LENOG_|LOS_|SSO_|SQLITE_|SESSION_|BACKUP_|RESTORE_|AWS_|PG|REPLIT_DEPLOYMENT$|NODE_OPTIONS$|NODE_TLS_REJECT_UNAUTHORIZED$|PORT$)/.test(key)));
  return { ...env, NODE_ENV: 'test', REPLIT_DEPLOYMENT: '0', DATABASE_BACKEND: 'sqlite' };
}
