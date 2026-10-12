import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/backup-postgres.py', import.meta.url));
const fakeUrl = 'postgresql://backup-user:private-test-password@unreachable.invalid/lenog?sslmode=verify-full';

test('backup planning is offline and never reveals the credential', () => {
  const result = spawnSync('python3', [script], {
    encoding: 'utf8', env: { ...process.env, BACKUP_DATABASE_URL: fakeUrl }, timeout: 2000,
  });
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.database_connected, false);
  assert.equal(plan.backup_created, false);
  assert.equal(plan.target.database, 'lenog');
  assert.ok(!result.stdout.includes('private-test-password'));
});

test('backup execution refuses an unconfirmed target before attempting a connection', () => {
  const result = spawnSync('python3', [script, '--execute', '--approved-target-id', 'wrong-target', '--output-dir', '/tmp'], {
    encoding: 'utf8', env: { ...process.env, BACKUP_DATABASE_URL: fakeUrl }, timeout: 2000,
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /no connection attempted/);
  assert.ok(!result.stderr.includes('private-test-password'));
});
