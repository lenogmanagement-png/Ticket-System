import test from 'node:test';
import assert from 'node:assert/strict';
import { compareRows } from '../scripts/plan-postgres-recovery.js';

test('recovery comparison identifies missing, conflicting and target-only records without merging', () => {
  const source = [{ id: 1, title: 'Original' }, { id: 2, title: 'Missing' }];
  const target = [{ id: 1, title: 'Changed in production' }, { id: 3, title: 'New submission' }];
  const before = structuredClone(target);
  const result = compareRows('tickets', ['id', 'title'], source, target);
  assert.deepEqual(result.missingKeys, [2]);
  assert.deepEqual(result.conflictingKeys, [1]);
  assert.deepEqual(result.targetOnlyKeys, [3]);
  assert.deepEqual(target, before);
});

test('binary attachments compare by content, and record digests ignore row order', () => {
  const source = [{ ticket_id: 1, data: Buffer.from([0, 255]) }, { ticket_id: 2, data: Buffer.from([3]) }];
  const target = [{ ticket_id: 2, data: Buffer.from([3]) }, { ticket_id: 1, data: Buffer.from([0, 255]) }];
  const result = compareRows('ticket_attachments', ['ticket_id', 'data'], source, target);
  assert.equal(result.sourceRecordsSha256, result.targetRecordsSha256);
  target[1].data = Buffer.from([0, 254]);
  assert.deepEqual(compareRows('ticket_attachments', ['ticket_id', 'data'], source, target).conflictingKeys, [1]);
});

test('session and external identity keys are hashed in reports', () => {
  const sessions = compareRows('sessions', ['sid', 'data'], [{ sid: 'private-session-id', data: '{}' }], []);
  assert.match(sessions.missingKeys[0], /^sha256:/);
  assert.ok(!JSON.stringify(sessions).includes('private-session-id'));
  const identities = compareRows('sso_identities', ['issuer', 'sub'], [{ issuer: 'https://issuer.test', sub: 'employee-identity' }], []);
  assert.match(identities.missingKeys[0], /^sha256:/);
  assert.ok(!JSON.stringify(identities).includes('employee-identity'));
});
