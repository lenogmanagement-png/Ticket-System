// Seeds default accounts for first-time setup / demos.
// Run with: npm run seed
import bcrypt from 'bcryptjs';
if (process.env.NODE_ENV === 'production' || ['1', 'true'].includes(process.env.REPLIT_DEPLOYMENT)) {
  throw new Error('Demo accounts cannot be seeded in production.');
}
process.env.DATABASE_BACKEND ||= 'postgres';
const { default: db } = await import('./runtimeDb.js');
await db.ready();

const accounts = [
  { name: 'Super Admin',     email: 'superadmin@example.com', password: 'superadmin123', role: 'admin' },
  { name: 'Admin',           email: 'admin@example.com',     password: 'admin123',     role: 'admin' },
  { name: 'Pat Personnel',   email: 'personnel@example.com', password: 'personnel123', role: 'personnel' },
  { name: 'Uma User',        email: 'user@example.com',      password: 'user123',      role: 'user' },
];

const insert = db.prepare(
  'INSERT INTO users (name, email, password_hash, role) VALUES (?, ?, ?, ?)'
);

let created = 0;
for (const a of accounts) {
  const exists = await db.prepare('SELECT id FROM users WHERE email = ?').get(a.email);
  if (exists) {
    console.log(`• ${a.email} already exists — skipping`);
  } else {
    await insert.run(a.name, a.email, bcrypt.hashSync(a.password, 10), a.role);
    created++;
  }
  if (exists) continue;
  console.log(`✓ created ${a.role}: ${a.email} / ${a.password}`);
}

console.log(`\nDone. ${created} account(s) created.`);
await db.close();
