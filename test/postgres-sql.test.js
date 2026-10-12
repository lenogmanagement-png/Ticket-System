import test from 'node:test';
import assert from 'node:assert/strict';
import { postgresSql, UTC_NOW } from '../src/postgresSql.js';

test('PostgreSQL compatibility binds values without touching literal question marks', () => {
  assert.equal(postgresSql("SELECT '?' AS text WHERE name = ? AND title LIKE ?"),
    "SELECT '?' AS text WHERE name = $1 AND title ILIKE $2");
  assert.equal(postgresSql('SELECT * FROM users WHERE email = ? COLLATE NOCASE AND id != ?'),
    'SELECT * FROM users WHERE LOWER(email) = LOWER($1) AND id != $2');
  assert.equal(postgresSql("UPDATE tickets SET updated_at = datetime('now') WHERE id = ?"),
    `UPDATE tickets SET updated_at = ${UTC_NOW} WHERE id = $1`);
  assert.equal(postgresSql("SELECT IFNULL(department, '') WHERE id = ?"),
    "SELECT COALESCE(department, '') WHERE id = $1");
});
