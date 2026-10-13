import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isolatedTestEnvironment } from '../test/isolatedEnvironment.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const requested = process.argv.slice(2);
const files = requested.length ? requested : readdirSync(new URL('../test/', import.meta.url))
  .filter(file => file.endsWith('.test.js')).sort().map(file => `test/${file}`);
const child = spawn(process.execPath, ['--test', ...files], {
  cwd: root, env: isolatedTestEnvironment(), stdio: 'inherit',
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
child.on('error', error => { console.error(error.message); process.exitCode = 1; });
child.on('exit', (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
