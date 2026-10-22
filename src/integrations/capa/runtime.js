import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { disabledCapaAdapter } from '../../capa/errors.js';
import { verifyCapaProductionTarget } from '../../capa/productionTarget.js';
import { verifyCapaDevelopmentTarget, independentCapaPostgresUrl } from '../../capa/developmentTarget.js';
import { createCapaPostgresStore, capaIdentityBridge } from '../../capa/postgresStore.js';
import { publishedRuntime } from '../../ssoDeployment.js';
import { verifyCapaProtections } from '../../capa/protectionReadiness.js';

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
  const production = publishedRuntime(options.env);
  if (production && options.env.LENOG_CAPA_NATIVE_ENABLED !== '1') {
    return { adapter: disabledCapaAdapter(), simulation: null };
  }
  if (production || options.env.TICKETING_DEV_CAPA_NATIVE === '1') {
    try {
    if (production) verifyCapaProductionTarget(options.env, options.database);
    const separate = production || !!independentCapaPostgresUrl(options.env);
    if (!production && (!separate || options.database.kind === 'sqlite')) verifyCapaDevelopmentTarget(options);
    if (options.env.TICKETING_DEV_CAPA_SIMULATOR === '1') throw new Error('Choose native CAPA or the simulator, never both.');
    if (!separate && options.database.kind === 'postgres') throw new Error('Native CAPA PostgreSQL requires its own explicit connection configuration.');
    const database = separate ? createCapaPostgresStore(options.env) : options.database;
    try {
    const columns = {
      capa_records: 'id,capa_no,title,description,capa_type,department,date_issued,due_date,root_cause,status,created_by,version,created_at,updated_at',
      capa_actions: 'id,capa_id,description,assigned_to,due_date,status,progress,completion_note,created_at,updated_at',
      capa_comments: 'id,capa_id,author_id,body,created_at',
      capa_events: 'id,capa_id,actor_id,action,before_json,after_json,note,created_at',
      capa_receipts: 'user_id,request_key,operation,payload_hash,resource_id',
      ...(database.kind === 'postgres' ? {} : { capa_counter: 'singleton,next_number' }),
    };
    for (const [table, fields] of Object.entries(columns)) {
      await database.prepare(`SELECT ${fields} FROM ${table} LIMIT 0`).all();
    }
    if (database.kind === 'postgres') {
      const names = Object.keys(columns);
      const relations = await database.prepare(`SELECT c.relname, c.relpersistence, c.relkind
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relname IN (${names.map(() => '?').join(',')})`).all(...names);
      if (names.some(name => !relations.some(row => row.relname === name && row.relpersistence === 'p' && ['r','p'].includes(row.relkind)))) {
        throw new Error('Native CAPA PostgreSQL tables must be permanent logged tables. Startup did not change schema or records.');
      }
      if (production) {
        for (const name of [...names, 'users']) {
          const privileges = name === 'users' ? 'SELECT'
            : ['capa_records', 'capa_actions'].includes(name) ? 'SELECT,INSERT,UPDATE' : 'SELECT,INSERT';
          for (const privilege of privileges.split(',')) {
            const result = await database.prepare('SELECT has_table_privilege(current_user, ?, ?) AS allowed').get(`public.${name}`, privilege);
            if (!result.allowed) throw new Error('Required native CAPA table permission missing.');
          }
        }
        for (const name of ['records', 'actions', 'comments', 'events']) {
          const result = await database.prepare("SELECT has_sequence_privilege(current_user, ?, 'USAGE') AS allowed").get(`public.capa_${name}_id_seq`);
          if (!result.allowed) throw new Error('Required native CAPA sequence permission missing.');
        }
        const identity = await database.prepare(`SELECT a.attidentity,
          pg_get_serial_sequence('public.capa_records','id') AS sequence,
          EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid=a.attrelid
            AND k.contype='p' AND k.conkey=ARRAY[a.attnum]) AS primary_key,
          EXISTS (SELECT 1 FROM pg_constraint k JOIN pg_attribute ref
            ON ref.attrelid=k.conrelid AND ref.attname='capa_no' AND NOT ref.attisdropped
            WHERE k.conrelid=a.attrelid AND k.contype='u' AND k.conkey=ARRAY[ref.attnum]) AS unique_reference
          FROM pg_attribute a WHERE a.attrelid='public.capa_records'::regclass
          AND a.attname='id' AND NOT a.attisdropped`).get();
        if (identity?.attidentity !== 'd' || !identity.sequence || !identity.primary_key || !identity.unique_reference) {
          throw new Error('Native CAPA record identity, primary key and unique reference constraint required.');
        }
        const sequencePermission = await database.prepare("SELECT has_sequence_privilege(current_user, ?, 'USAGE') AS allowed").get(identity.sequence);
        if (!sequencePermission.allowed) throw new Error('Required native CAPA identity permission missing.');
        await verifyCapaProtections(database, { counterRequired: false });
      }
    }
    return { native: true, database, ...(separate && !production ? capaIdentityBridge(options.database, database) : {}),
      close: separate ? () => database.close() : async () => {} };
    } catch (error) { if (separate) await database.close(); throw error; }
    } catch (error) {
      if (!production) throw error;
      // A CAPA readiness failure must not interrupt existing Ticketing or sessions.
      console.error('Native CAPA activation refused; verify CAPA configuration, schema and permissions.');
      return { adapter: disabledCapaAdapter(), simulation: null };
    }
  }
  if (!capaSimulationPermitted(options)) return { adapter: disabledCapaAdapter(), simulation: null };
  // Synthetic records are not imported, loaded, or exposed by the normal runtime.
  const { createCapaSimulation } = await import('./development/simulator.js');
  return createCapaSimulation(options);
}
