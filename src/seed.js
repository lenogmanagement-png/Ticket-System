// Seeds default accounts for first-time setup / demos.
// Run with: npm run seed
import bcrypt from 'bcryptjs';
import db from './db.js';

const accounts = [
  { name: 'Admin',           email: 'admin@example.com',     password: 'admin123',     role: 'admin' },
  { name: 'Pat Personnel',   email: 'personnel@example.com', password: 'personnel123', role: 'personnel' },
  { name: 'Uma User',        email: 'user@example.com',      password: 'user123',      role: 'user' },
];

const insert = db.prepare(
  'INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)'
);

let created = 0;
for (const a of accounts) {
  const exists = db.prepare('SELECT id FROM users WHERE email = ?').get(a.email);
  if (exists) {
    console.log(`• ${a.email} already exists — skipping`);
    continue;
  }
  insert.run(a.name, a.email, bcrypt.hashSync(a.password, 10), a.role);
  console.log(`✓ created ${a.role}: ${a.email} / ${a.password}`);
  created++;
}

console.log(`\nDone. ${created} account(s) created.`);
