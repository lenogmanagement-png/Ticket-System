import { databaseIdentity, editorDatabaseTarget } from '../databaseIdentity.js';
import { publishedRuntime } from '../ssoDeployment.js';

const refuse = code => { throw Object.assign(new Error(code), { code }); };

// V2 never opens another pool or changes Ticketing's selected connection. For
// Production, its existing pool must match the platform-supplied managed target.
export function assertCapaV2Target(database, env = process.env) {
  const production = publishedRuntime(env);
  if (!production && database.kind === 'sqlite') return;
  if (database.kind !== 'postgres') refuse('CAPA_V2_POSTGRES_REQUIRED');
  if (!env.DATABASE_URL) refuse('CAPA_V2_MANAGED_TARGET_REQUIRED');
  const managed = databaseIdentity(env.DATABASE_URL);
  if (production && editorDatabaseTarget(env.DATABASE_URL)) refuse('CAPA_V2_DEVELOPMENT_TARGET_REFUSED');
  if (env.LENOG_DATABASE_URL && databaseIdentity(env.LENOG_DATABASE_URL) !== managed) refuse('CAPA_V2_DATABASE_TARGET_MISMATCH');
  if (!database.connectionIdentity || database.connectionIdentity.fingerprint !== managed) refuse('CAPA_V2_DATABASE_TARGET_MISMATCH');
}
