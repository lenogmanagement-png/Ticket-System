// Portal access tokens stay encrypted in the existing server-side session store.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
const key = () => createHash('sha256').update(`lenog-portal-token:${process.env.SESSION_SECRET || 'dev-secret-change-me'}`).digest();
export function sealPortalToken(token) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const encrypted = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map((part) => part.toString('base64url')).join('.');
}
export function openPortalToken(token) {
  const [iv, tag, encrypted] = token.split('.').map((part) => Buffer.from(part, 'base64url'));
  const decipher = createDecipheriv('aes-256-gcm', key(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
}
