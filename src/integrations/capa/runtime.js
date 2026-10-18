import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { createCapaAdapter } from './adapter.js';

export function capaSimulationPermitted({ env, root, database }) {
  if (env.NODE_ENV !== 'development' || ![undefined, '', '0', 'false'].includes(env.REPLIT_DEPLOYMENT)
      || env.TICKETING_DEV_PREVIEW !== '1' || env.TICKETING_DEV_CAPA_SIMULATOR !== '1'
      || env.DATABASE_BACKEND !== 'sqlite' || database?.kind !== 'sqlite' || database?.storageMode !== 'sqlite'
      || env.DATABASE_URL || env.LENOG_DATABASE_URL || env.LENOG_CAPA_ENABLED === 'true' || env.LENOG_OPS_CAPA_BASE_URL) return false;
  // Release packaging removes both modules. Flags cannot restore missing code;
  // fail closed rather than attempting a development import in a release copy.
  if (!existsSync(resolve(root, 'src/integrations/capa/development/simulator.js'))
      || !existsSync(resolve(root, 'src/integrations/capa/development/fixtures.js'))) return false;
  try {
    const expected = resolve(root, 'data/development/ticketing.db');
    if (env.DATABASE_PATH !== expected || realpathSync(expected) !== expected || !lstatSync(expected).isFile()) return false;
    for (const path of [resolve(root, 'data'), resolve(root, 'data/development'), expected]) {
      if (lstatSync(path).isSymbolicLink()) return false;
    }
    for (const suffix of ['-wal', '-shm']) if (existsSync(expected + suffix) && lstatSync(expected + suffix).isSymbolicLink()) return false;
    return true;
  } catch { return false; }
}

export async function createCapaRuntime(options) {
  if (!capaSimulationPermitted(options)) return { adapter: createCapaAdapter({ env: options.env }), simulation: null };
  // Synthetic records are not imported, loaded, or exposed by the normal runtime.
  const { createCapaSimulation } = await import('./development/simulator.js');
  return createCapaSimulation(options);
}
