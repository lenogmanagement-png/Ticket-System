import { readFile, writeFile } from 'node:fs/promises';
import { createDecipheriv } from 'node:crypto';
const [input, output] = process.argv.slice(2);
if (!input || !output || !/^[a-fA-F0-9]{64}$/.test(process.env.BACKUP_ENCRYPTION_KEY || '')) {
  throw new Error('Usage: node scripts/decrypt-backup.js <encrypted-file> <new-output.dump>; set BACKUP_ENCRYPTION_KEY.');
}
const body = await readFile(input);
if (body.subarray(0, 8).toString() !== 'LNGBK001' || body.length <= 36) throw new Error('Unsupported or incomplete backup.');
const decipher = createDecipheriv('aes-256-gcm', Buffer.from(process.env.BACKUP_ENCRYPTION_KEY, 'hex'), body.subarray(8, 20));
decipher.setAuthTag(body.subarray(20, 36));
const plaintext = Buffer.concat([decipher.update(body.subarray(36)), decipher.final()]);
await writeFile(output, plaintext, { flag: 'wx', mode: 0o600 });
console.log('Decrypted to a new archive. No database was connected or modified.');
