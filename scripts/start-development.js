import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, readFileSync, writeFileSync, lstatSync, existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { developmentPreviewConfig } from '../src/developmentPreview.js';
import { prepareDevelopmentPort } from '../src/developmentServerPort.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
if (args.some(arg => !['--capa-simulator', '--capa-native', '--capa-postgres', '--managed', '--capa-v2', '--focal-demo'].includes(arg))) throw new Error('Unknown development option.');
if (args.includes('--capa-v2') && args.some(arg => ['--capa-native','--capa-simulator','--capa-postgres'].includes(arg))) throw new Error('Choose CAPA V2 or V1 options.');
if (args.includes('--capa-native') && args.includes('--capa-simulator')) throw new Error('Choose native CAPA or the simulator.');
if (args.includes('--focal-demo') && args.some(arg => ['--capa-v2','--capa-native','--capa-postgres','--capa-simulator'].includes(arg))) throw new Error('Focal testing uses its own isolated fixture; do not combine CAPA modes.');
const source = { ...process.env };
if (args.includes('--capa-v2')) {
  source.DEV_CAPA_V2 = '1';
  delete source.DEV_CAPA_NATIVE; delete source.DEV_CAPA_POSTGRES; delete source.DEV_CAPA_SIMULATOR;
}
if (args.includes('--capa-simulator')) { source.DEV_CAPA_SIMULATOR = '1'; delete source.DEV_CAPA_NATIVE; }
if (args.includes('--capa-native')) { source.DEV_CAPA_NATIVE = '1'; delete source.DEV_CAPA_SIMULATOR; }
if (args.includes('--capa-postgres')) source.DEV_CAPA_POSTGRES = '1';
const config = developmentPreviewConfig(source, root);
const previous = await prepareDevelopmentPort({
  root, port: Number(config.environment.PORT), replaceExisting: args.includes('--managed'),
});
if (previous) console.log(`Start App: gracefully replaced duplicate development server ${previous}.`);
if (args.includes('--focal-demo')) {
  // This branch runs before opening/initializing persistent Preview storage.
  // The synthetic child strips all database/identity credentials itself.
  const { startFocalDemo } = await import('./start-focal-demo.js');
  const demo = await startFocalDemo({ port: Number(config.environment.PORT) });
  console.log(`Development focal testing ready at ${config.origin}/demo; fresh synthetic SQLite only; existing Preview records are disconnected and preserved.`);
  for (const signal of ['SIGTERM','SIGINT']) process.once(signal, () => demo.stop().then(() => process.exit(0)));
} else {
const directory = resolve(root, 'data/development');
mkdirSync(directory, { recursive: true, mode: 0o700 });
if (lstatSync(directory).isSymbolicLink()) throw new Error('Development storage must not be a symlink.');
for (const name of ['ticketing.db', 'ticketing.db-wal', 'ticketing.db-shm']) {
  const file = resolve(directory, name);
  if (existsSync(file) && lstatSync(file).isSymbolicLink()) throw new Error('Development database files must not be symlinks.');
}
const keyFile = resolve(directory, '.session-secret');
try { writeFileSync(keyFile, randomBytes(48).toString('base64url'), { flag: 'wx', mode: 0o600 }); }
catch (error) { if (error.code !== 'EEXIST') throw error; }
if (lstatSync(keyFile).isSymbolicLink()) throw new Error('Development session key must not be a symlink.');
config.environment.SESSION_SECRET = readFileSync(keyFile, 'utf8').trim();
if (config.environment.SESSION_SECRET.length < 32) throw new Error('The development session key is invalid.');
for (const key of Object.keys(process.env)) if (!(key in config.environment)) delete process.env[key];
Object.assign(process.env, config.environment);
console.log(`Development Preview: ${config.origin}; isolated development database; OIDC ${config.configured ? 'configured' : 'registration required'}.`);
console.log(`Development callback: ${config.callback}`);
if (config.environment.TICKETING_DEV_CAPA_SIMULATOR === '1') console.log('CAPA TEST DATA simulator requested; external OPS connectivity remains disabled.');
await import('../server.js');

}
