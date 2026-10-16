import test from 'node:test';
import assert from 'node:assert/strict';
import { isolatedTestEnvironment } from './isolatedEnvironment.js';

test('test launcher discards live database, identity and backup settings without changing the parent', () => {
  const parent = { PATH: '/bin', HOME: '/home/test', NODE_ENV: 'production', REPLIT_DEPLOYMENT: '1',
    DATABASE_BACKEND: 'postgres', DATABASE_PATH: '/live/ticketing.db', DATABASE_URL: 'live',
    LENOG_DATABASE_URL: 'live-custom', LOS_PORTAL_URL: 'https://live.example', LOS_VERIFICATION_ACCESS_TOKEN: 'live-token', SSO_ISSUER: 'live-portal', SESSION_SECRET: 'live-secret',
    BACKUP_DATABASE_URL: 'live-backup', RESTORE_DATABASE_URL: 'live-restore', AWS_ACCESS_KEY_ID: 'live-key',
    DEV_SSO_CLIENT_SECRET: 'development-secret', TICKETING_DEV_PREVIEW: '1', PGHOST: 'live-postgres', NODE_OPTIONS: '--import /live/config.js', PORT: '5000' };
  const before = { ...parent };
  assert.deepEqual(isolatedTestEnvironment(parent), {
    PATH: '/bin', HOME: '/home/test', NODE_ENV: 'test', REPLIT_DEPLOYMENT: '0', DATABASE_BACKEND: 'sqlite',
  });
  assert.deepEqual(parent, before);
});
