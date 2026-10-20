import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isolatedApp } from './isolatedApp.js';
import { issueFixtureSession } from './fixtureSession.js';

export async function nativeCapaApp(t) {
  const app = await isolatedApp(t, { developmentPreview: true });
  app.db.exec(readFileSync(new URL('../schema/capa-development.sql', import.meta.url), 'utf8'));
  const users = {};
  for (const [name, role] of [['owner', 'user'], ['manager', 'personnel'], ['reviewer', 'admin'], ['outsider', 'user']]) {
    const userId = app.db.prepare('INSERT INTO users(name,email,password_hash,role) VALUES (?,?,?,?)').run(name, `${name}@native.test`, 'unused', role).lastInsertRowid;
    users[name] = { id: userId, cookie: issueFixtureSession(app.db, userId, app.secret) };
  }
  const environment = { NODE_ENV: 'development', TICKETING_DEV_PREVIEW: '1', TICKETING_DEV_CAPA_NATIVE: '1' };
  const startNative = () => app.start(environment);
  await startNative();
  const request = async (path, { actor = 'owner', method = 'GET', body, key, headers = {} } = {}) => {
    const response = await fetch(`${app.origin}/api/capa${path}`, { method, headers: {
      ...(actor ? { Cookie: users[actor].cookie } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}), ...(key ? { 'Idempotency-Key': key } : {}), ...headers,
    }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: await response.json() };
  };
  return { ...app, startNative, users, request };
}
export const capaFields = { title: 'Native safety improvement', description: 'Investigate and prevent recurrence', department: 'Operation', capaType: 'Corrective', dateIssued: '2026-10-20', dueDate: '2026-11-20', rootCause: 'Incomplete inspection process' };
export const requestKey = () => randomUUID();
