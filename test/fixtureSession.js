import { randomUUID, createHmac } from 'node:crypto';
import { tmpdir } from 'node:os';

// Route tests authenticate ordinary users through isolated session fixtures.
// The separate OIDC suite tests actual Portal provisioning and authorization.
export function sessionFixture(userId, secret) {
  const sid = randomUUID();
  const expires = Date.now() + 3600000;
  const data = JSON.stringify({ userId, cookie: { originalMaxAge: 3600000, expires: new Date(expires).toISOString(), httpOnly: true, path: '/', sameSite: 'lax' } });
  const signature = createHmac('sha256', secret).update(sid).digest('base64').replace(/=+$/, '');
  return { sid, expires, data, cookie: `connect.sid=${encodeURIComponent(`s:${sid}.${signature}`)}` };
}

export function issueFixtureSession(db, userId, secret) {
  if (!db.name.startsWith(`${tmpdir()}/`)) throw new Error('Session fixtures require a temporary database.');
  const fixture = sessionFixture(userId, secret);
  db.prepare('INSERT INTO sessions(sid, expires, data) VALUES (?, ?, ?)').run(fixture.sid, fixture.expires, fixture.data);
  return fixture.cookie;
}
