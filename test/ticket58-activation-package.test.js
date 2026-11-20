import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { activationSql, grantsPreviewSql } from '../scripts/prepare-ticket58-activation.js';
import { performanceApp, postgresAvailable } from './ticketPerformanceFixture.js';

test('activation package exactly matches reviewed sources and grants preview remains read only', () => {
  assert.equal(readFileSync(new URL('../schema/tms-system-category-routing.sql', import.meta.url), 'utf8'), activationSql);
  assert.equal(readFileSync(new URL('../ops/tms-ticket58-grants-preview.sql', import.meta.url), 'utf8'), grantsPreviewSql);
  assert.equal((activationSql.match(/^BEGIN;$/gm) || []).length, 1);
  assert.equal((activationSql.match(/^COMMIT;$/gm) || []).length, 1);
  const executable = grantsPreviewSql.replace(/--[^\n]*|\$template\$[\s\S]*?\$template\$|'(?:''|[^'])*'/g, ' ');
  assert.ok(!/\b(?:GRANT|REVOKE|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|EXECUTE)\b/i.test(executable));
});

test('synthetic PostgreSQL activation: ID 10 guard, atomic rollback, preservation, repeatability and native grants',
  { skip: !postgresAvailable, timeout: 60000 }, async t => {
    const app = await performanceApp(t), db = await app.pool.connect();
    try {
      await db.query(`ALTER TABLE tickets DROP COLUMN system_category_id;
        ALTER TABLE tickets DROP COLUMN routing_queue;
        DROP TABLE ticket_notifications,ticket_notification_preferences,system_category_events,system_categories;
        ALTER TABLE users DROP COLUMN ticketing_scope;`);
      await db.query("INSERT INTO ticket_comments(ticket_id,author_id,body) VALUES(1,2,'Retained synthetic comment')");
      await db.query("INSERT INTO ticket_attachments(ticket_id,name,mime_type,size,data) VALUES(1,'fixture.png','image/png',3,$1)", [Buffer.from([1, 2, 3])]);
      await db.query("CREATE TABLE activation_fixture_audit(id integer PRIMARY KEY,note text); INSERT INTO activation_fixture_audit VALUES(1,'Retain existing audit record')");
      const retained = ['ticket_comments','ticket_attachments','sso_identities','sessions','submission_receipts','login_attempts','activation_fixture_audit'];
      const baseline = {};
      for (const table of retained) baseline[table] = (await db.query(`SELECT * FROM ${table} ORDER BY 1`)).rows;
      // Source tables contain synthetic users and 1000 tickets in a new localhost DB.
      const tickets = (await db.query('SELECT * FROM tickets ORDER BY id')).rows;
      const events = (await db.query('SELECT * FROM ticket_events ORDER BY id')).rows;
      await assert.rejects(db.query(activationSql), /Expected unique active Isaac ID 10/);
      await db.query('ROLLBACK');
      assert.equal((await db.query("SELECT to_regclass('public.system_categories') AS relation")).rows[0].relation, null);
      await db.query("INSERT INTO users(id,name,email,password_hash,role) VALUES(10,'Synthetic Isaac','isaac@lenog.com.my','synthetic-hash','admin')");
      await db.query("UPDATE users SET status='rejected' WHERE id=10");
      await assert.rejects(db.query(activationSql), /Expected unique active Isaac ID 10/);
      await db.query('ROLLBACK');
      await db.query("UPDATE users SET status='active' WHERE id=10");
      const users = (await db.query('SELECT id,name,email,password_hash,role,status,deleted_at FROM users ORDER BY id')).rows;
      // Inject a failure AFTER base routing installation. Neither half may commit.
      const broken = activationSql.replace("UPDATE users SET ticketing_scope='super_admin'", "SELECT 1/0; UPDATE users SET ticketing_scope='super_admin'");
      await assert.rejects(db.query(broken), error => error.code === '22012');
      await db.query('ROLLBACK');
      assert.equal((await db.query("SELECT to_regclass('public.system_categories') AS relation")).rows[0].relation, null);
      assert.equal((await db.query("SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema='public' AND table_name='users' AND column_name='ticketing_scope'")).rows[0].n, 0);
      await db.query(activationSql); await db.query(activationSql);
      assert.deepEqual((await db.query('SELECT id,name,email,password_hash,role,status,deleted_at FROM users ORDER BY id')).rows, users);
      const after = (await db.query('SELECT * FROM tickets ORDER BY id')).rows.map(({ system_category_id, routing_queue, ...row }) => {
        assert.equal(system_category_id, null); assert.equal(routing_queue, null); return row;
      });
      assert.deepEqual(after, tickets);
      assert.deepEqual((await db.query('SELECT * FROM ticket_events ORDER BY id')).rows, events);
      for (const table of retained) assert.deepEqual((await db.query(`SELECT * FROM ${table} ORDER BY 1`)).rows, baseline[table], table);
      assert.equal((await db.query("SELECT primary_focal_id FROM system_categories WHERE id='project-hub'")).rows[0].primary_focal_id, 10);
      assert.equal((await db.query('SELECT ticketing_scope FROM users WHERE id=10')).rows[0].ticketing_scope, 'system_focal');
      const checks = await db.query(readFileSync(new URL('../ops/tms-ticket58-production-verification.sql', import.meta.url), 'utf8'));
      assert.ok(Object.values(checks.find(r => r.rows?.[0]?.unique_exact_email_account !== undefined).rows[0]).every(Boolean));
      const readOnly = await db.query(grantsPreviewSql);
      assert.equal(readOnly.find(r => r.rows?.[0]?.status).rows[0].sql_for_separate_approval, null);
      await db.query('CREATE ROLE "fixture web" NOLOGIN; CREATE ROLE "fixture backup" NOLOGIN');
      const preview = grantsPreviewSql.replace('NULL::text AS runtime_role, NULL::text AS backup_role', "'fixture web'::text AS runtime_role, 'fixture backup'::text AS backup_role");
      const rows = await db.query(preview);
      const native = rows.find(r => r.rows?.[0]?.sql_for_separate_approval).rows[0].sql_for_separate_approval;
      assert.ok(!native.includes(':"')); assert.ok(native.includes('TO "fixture web"'));
      assert.equal((await db.query("SELECT has_column_privilege('fixture web','public.tickets','system_category_id','INSERT') AS allowed")).rows[0].allowed, false, 'preview must grant nothing');
      await db.query(native); // ONLY the new temporary localhost fixture roles.
      const permissions = (await db.query(`SELECT
        has_column_privilege('fixture web','public.tickets','system_category_id','INSERT') AS ticket_category_insert,
        has_column_privilege('fixture web','public.tickets','routing_queue','UPDATE') AS ticket_queue_update,
        has_column_privilege('fixture web','public.users','ticketing_scope','UPDATE') AS scope_update,
        has_column_privilege('fixture backup','public.users','ticketing_scope','SELECT') AS backup_scope_read,
        has_column_privilege('fixture web','public.users','role','UPDATE') AS shared_role_update,
        has_table_privilege('fixture web','public.system_category_events','DELETE') AS audit_delete
      `)).rows[0];
      assert.deepEqual(permissions, { ticket_category_insert: true, ticket_queue_update: true, scope_update: true,
        backup_scope_read: true, shared_role_update: false, audit_delete: false });
    } finally { await db.query('ROLLBACK').catch(() => {}); db.release(); }
  });
