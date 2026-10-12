import { readFile } from 'node:fs/promises';
import pg from 'pg';

if (process.env.NODE_ENV === 'production' || ['1', 'true'].includes(process.env.REPLIT_DEPLOYMENT)) {
  throw new Error('Schema changes are development-only. Use the guarded fresh initializer for a new production database; existing production requires separate approval.');
}
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
try {
  const sql = await readFile(new URL('../schema/postgres.sql', import.meta.url), 'utf8');
  await pool.query(`BEGIN;\n${sql}\nCOMMIT;`);
  console.log('Development PostgreSQL schema applied. No production database was modified.');
} finally {
  await pool.end();
}
