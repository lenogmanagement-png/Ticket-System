import test from 'node:test';
import assert from 'node:assert/strict';
import { postgresTarget, protectManagedRecords } from '../src/postgresTarget.js';

test('managed production accepts the platform connection without custom markers, roles or TLS overrides', () => {
  const url = 'postgresql://app@managed.example/database?sslmode=require';
  assert.deepEqual(postgresTarget({ DATABASE_URL: url }, true), { mode: 'replit-managed', connectionString: url });
  assert.throws(() => postgresTarget({}, true), /Enable the Replit production database/);
  assert.throws(() => postgresTarget({ DATABASE_URL: 'invalid secret string' }, true), error =>
    error.message === 'Invalid PostgreSQL connection configuration.');
});

test('explicit custom connections retain their identity and certificate requirements', () => {
  const remote = 'postgresql://web@custom.example/database?sslmode=verify-full';
  assert.throws(() => postgresTarget({ LENOG_DATABASE_URL: remote }, true), /LENOG_LAUNCH_ID/);
  assert.throws(() => postgresTarget({ LENOG_DATABASE_URL: remote.replace('verify-full', 'require'), LENOG_LAUNCH_ID: 'launch' }, true), /verify-full/);
  assert.equal(postgresTarget({ DATABASE_URL: 'postgresql://ignored@other.example/db',
    LENOG_DATABASE_URL: remote, LENOG_LAUNCH_ID: 'launch' }, true).mode, 'custom');
});

test('managed requests cannot destroy retained records, but session and throttle cleanup still work', () => {
  for (const sql of ['DELETE FROM tickets WHERE id = ?', 'DELETE FROM "public"."ticket_events" WHERE ticket_id = ?',
    '/* cleanup */ DELETE FROM submission_receipts', 'TRUNCATE sessions, tickets',
    'DROP TABLE tickets', 'ALTER TABLE users DROP COLUMN email']) {
    assert.throws(() => protectManagedRecords(sql), { code: 'TICKET_RETENTION' });
  }
  for (const sql of ['DELETE FROM sessions WHERE sid = ?', 'DELETE FROM login_attempts WHERE expires < ?',
    'UPDATE tickets SET status = ? WHERE id = ?', "SELECT 'DELETE FROM tickets' AS example"]) {
    assert.doesNotThrow(() => protectManagedRecords(sql));
  }
});
