import { publishedRuntime } from '../ssoDeployment.js';
import { targetId } from '../launchTarget.js';

// An explicit CAPA pool to the existing Management database; no external store.
export function verifyCapaProductionTarget(env, database) {
  if (!publishedRuntime(env) || env.LENOG_CAPA_NATIVE_ENABLED !== '1'
      || database?.kind !== 'postgres' || env.DATABASE_BACKEND !== 'postgres') {
    throw new Error('Native Production CAPA requires explicit activation and existing Management PostgreSQL storage.');
  }
  if (Object.keys(env).some(key => /^(?:TICKETING_DEV_CAPA_|DEV_CAPA_|CAPA_DEV_)/.test(key) && env[key])) {
    throw new Error('Development CAPA settings are forbidden in Production activation.');
  }
  const primary = env.LENOG_DATABASE_URL || env.DATABASE_URL;
  const connectionString = env.CAPA_DATABASE_URL || primary;
  if (targetId(connectionString) !== targetId(primary)) {
    throw new Error('Production CAPA must use the existing Management PostgreSQL database.');
  }
  return { connectionString };
}
