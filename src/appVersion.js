import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const files = ['server.js', 'package.json', 'package-lock.json'];
for (const directory of ['src', 'public', 'schema']) {
  if (existsSync(join(root, directory))) {
    for (const file of readdirSync(join(root, directory), { recursive: true })) {
      if (/\.(js|html|css|sql)$/.test(file)) files.push(`${directory}/${file}`);
    }
  }
}
const hash = createHash('sha256');
for (const file of files.sort()) {
  if (existsSync(join(root, file))) hash.update(file).update('\0').update(readFileSync(join(root, file))).update('\0');
}
export const appVersion = { release: 'durable-ticket-retention-v1', sourceSha256: hash.digest('hex') };
