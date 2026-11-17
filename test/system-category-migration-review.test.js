import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {performanceApp,postgresAvailable} from './ticketPerformanceFixture.js';

// Only a new temporary localhost PostgreSQL cluster is ever opened by this test.
test('production migration review: original rows/attachment bytes/roles/ACLs/triggers survive, lock timeout rolls back, grants stay narrow', {skip:!postgresAvailable,timeout:60000}, async t=>{
  const app=await performanceApp(t), db=await app.pool.connect(), blocker=await app.pool.connect();
  const schema='routing_review_fixture';
  const migration=readFileSync(new URL('../schema/system-categories-postgres.sql',import.meta.url),'utf8');
  const base=readFileSync(new URL('../schema/postgres.sql',import.meta.url),'utf8').split('-- System category configuration, inbox and nullable historical ticket mapping.')[0];
  const tables=['users','tickets','ticket_events','ticket_comments','ticket_attachments','sso_identities','sessions','submission_receipts','login_attempts'];
  const snapshot={};
  const quote=value=>'"'+value.replaceAll('"','""')+'"';
  const digest=rows=>createHash('sha256').update(JSON.stringify(rows)).digest('hex');
  const acl=()=>db.query(`SELECT c.relname,c.relowner,c.relacl::text FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname=$1 AND c.relname=ANY($2::text[]) ORDER BY c.relname`,[schema,tables]);
  const triggers=()=>db.query(`SELECT t.tgname,t.tgenabled,pg_get_triggerdef(t.oid) AS definition FROM pg_trigger t
    JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname=$1 AND NOT t.tgisinternal ORDER BY c.relname,t.tgname`,[schema]);
  try{
    await db.query(`CREATE SCHEMA ${schema}; SET search_path=${schema}`);
    await db.query(base);
    await db.query(`CREATE ROLE routing_review_web NOLOGIN; CREATE ROLE routing_review_backup NOLOGIN;
      GRANT USAGE ON SCHEMA ${schema} TO routing_review_web,routing_review_backup;
      GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO routing_review_web,routing_review_backup;
      GRANT INSERT,UPDATE ON users,tickets,sessions TO routing_review_web;
      GRANT INSERT ON ticket_events,ticket_comments,ticket_attachments,submission_receipts TO routing_review_web;
      GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA ${schema} TO routing_review_web;`);
    await db.query(`INSERT INTO users(id,name,email,password_hash,role,status,deleted_at) VALUES
      (1,'Synthetic Admin','admin@review.invalid','preserved-hash','admin','active',NULL),
      (21,'Isaac','isaac@review.invalid','existing-hash','user','active',NULL),
      (22,'Synthetic Backup','backup@review.invalid','backup-hash','personnel','active',NULL),
      (23,'Inactive user','inactive@review.invalid','inactive-hash','user','rejected',NULL),
      (24,'Deleted user','removed@review.invalid','removed-hash','user','active','2020-01-01');`);
    const statuses=['New','Acknowledged','In Progress','Done','Closed'];
    for(let i=0;i<statuses.length;i++) {
      await db.query(`INSERT INTO tickets(id,title,description,status,created_by,assigned_to,category,priority,department,created_at,updated_at,completed_at,completed_by,resolution_note)
        VALUES($1,$2,'Retained full description',$3,21,22,'Historical issue type','High','Project','2020-01-01','2020-02-01',$4,$5,$6)`,
        [100+i,'Legacy '+statuses[i],statuses[i],i>2?'2020-02-01':null,i>2?22:null,i>2?'Original resolution':null]);
      await db.query(`INSERT INTO ticket_events(ticket_id,action,to_status,actor_id,note) VALUES($1,'submit',$2,21,'Original historical note')`,[100+i,statuses[i]]);
      await db.query("INSERT INTO ticket_comments(ticket_id,author_id,body) VALUES($1,22,'Original remark')",[100+i]);
    }
    for(const [id,name,mime,bytes] of [[100,'original.png','image/png',Buffer.from('89504e470d0a1a0a','hex')],[104,'retained.pdf','application/pdf',Buffer.from('%PDF-1.4 synthetic fixture')]])
      await db.query('INSERT INTO ticket_attachments(ticket_id,name,mime_type,size,data) VALUES($1,$2,$3,$4,$5)',[id,name,mime,bytes.length,bytes]);
    await db.query(`INSERT INTO sso_identities(issuer,sub,user_id) VALUES('https://synthetic-provider.invalid','existing-isaac-identity',21);
      INSERT INTO submission_receipts(user_id,submission_key,payload_hash,ticket_id) VALUES(21,'original-receipt-key','original-payload-hash',100);
      INSERT INTO sessions(sid,expires,data) VALUES('original-session',9999999999999,'{"userId":21}');
      INSERT INTO login_attempts VALUES('original-bucket',2,9999999999999);
      CREATE FUNCTION review_retain() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Retained fixture rows'; END $$;
      CREATE TRIGGER review_retain_tickets BEFORE DELETE OR TRUNCATE ON tickets FOR EACH STATEMENT EXECUTE FUNCTION review_retain();`);
    for(const table of tables){
      const columns=(await db.query('SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 ORDER BY ordinal_position',[schema,table])).rows.map(r=>r.column_name);
      snapshot[table]={columns,...{rows:(await db.query(`SELECT ${columns.map(quote).join(',')} FROM ${schema}.${table} ORDER BY 1,2`)).rows}};
    }
    const beforeAcl=(await acl()).rows,beforeTriggers=(await triggers()).rows;
    const beforeRoles=(await db.query("SELECT rolname,rolsuper,rolcreatedb,rolcreaterole,rolcanlogin FROM pg_roles WHERE rolname LIKE 'routing_review_%' ORDER BY rolname")).rows;
    const beforeMemberships=(await db.query('SELECT roleid,member,admin_option FROM pg_auth_members ORDER BY roleid,member')).rows;
    const operatorPreflight=readFileSync(new URL('../ops/tms-system-category-preflight.sql',import.meta.url),'utf8')
      .replaceAll("'public'",`'${schema}'`).replaceAll('public.',schema+'.').replace('pg_catalog, public','pg_catalog, '+schema);
    await db.query(operatorPreflight); // Must also work while all routing objects are absent.
    // Make DDL contend with a real existing reader lock, proving the bounded abort path.
    await blocker.query(`BEGIN; LOCK TABLE ${schema}.tickets IN ROW SHARE MODE`);
    await db.query("SET lock_timeout='150ms'");
    await assert.rejects(db.query(migration),error=>error.code==='55P03');
    await db.query('ROLLBACK');await blocker.query('ROLLBACK');
    assert.equal((await db.query(`SELECT to_regclass('${schema}.system_categories') AS relation`)).rows[0].relation,null,'failed transaction left no partial migration');
    await db.query("SET lock_timeout='2s'");
    const started=performance.now();await db.query(migration);const elapsedMs=performance.now()-started;
    for(const [table,saved] of Object.entries(snapshot)) {
      const after=(await db.query(`SELECT ${saved.columns.map(quote).join(',')} FROM ${schema}.${table} ORDER BY 1,2`)).rows;
      assert.deepEqual(after,saved.rows,table+' original columns and binary values remain identical');
    }
    assert.deepEqual((await acl()).rows,beforeAcl,'existing table ownership/ACLs remain identical');
    assert.deepEqual((await triggers()).rows,beforeTriggers,'existing business safeguards remain installed');
    assert.deepEqual((await db.query("SELECT rolname,rolsuper,rolcreatedb,rolcreaterole,rolcanlogin FROM pg_roles WHERE rolname LIKE 'routing_review_%' ORDER BY rolname")).rows,beforeRoles);
    assert.deepEqual((await db.query('SELECT roleid,member,admin_option FROM pg_auth_members ORDER BY roleid,member')).rows,beforeMemberships);
    assert.equal((await db.query("SELECT primary_focal_id FROM system_categories WHERE id='project-hub'")).rows[0].primary_focal_id,21);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM tickets WHERE system_category_id IS NULL AND routing_queue IS NULL')).rows[0].n,5);
    const grants=readFileSync(new URL('../schema/system-categories-runtime-grants.sql',import.meta.url),'utf8')
      .replaceAll('public.',schema+'.').replaceAll(':"tms_runtime_role"','routing_review_web').replaceAll(':"tms_backup_role"','routing_review_backup');
    await db.query(grants);
    assert.deepEqual((await acl()).rows,beforeAcl,'targeted routing grants do not broaden core table ACLs');
    const permission=(await db.query(`SELECT
      (has_table_privilege('routing_review_web','${schema}.system_categories','SELECT')
       AND has_table_privilege('routing_review_web','${schema}.system_categories','INSERT')
       AND has_table_privilege('routing_review_web','${schema}.system_categories','UPDATE')) AS category_access,
      has_table_privilege('routing_review_web','${schema}.system_category_events','UPDATE') AS can_change_category_audit,
      has_table_privilege('routing_review_web','${schema}.system_category_events','DELETE') AS can_delete_category_audit,
      has_table_privilege('routing_review_backup','${schema}.ticket_notifications','SELECT') AS backup_can_read`)).rows[0];
    assert.equal(permission.category_access,true);assert.equal(permission.can_change_category_audit,false);assert.equal(permission.can_delete_category_audit,false);assert.equal(permission.backup_can_read,true);
    await db.query("UPDATE system_categories SET primary_focal_id=22 WHERE id='project-hub'");
    await db.query("INSERT INTO system_category_events(id,category_id,actor_id,before_config,after_config) VALUES('synthetic-admin-change','project-hub',1,'{}','{}')");
    await db.query(migration);
    assert.equal((await db.query("SELECT primary_focal_id FROM system_categories WHERE id='project-hub'")).rows[0].primary_focal_id,22,'rerun preserves administrator mapping');
    assert.equal((await db.query('SELECT count(*)::int AS n FROM system_category_events')).rows[0].n,8,'rerun adds no duplicate installation audit');
    // Check the prepared read-only operator queries using the same populated schema.
    const preflight=readFileSync(new URL('../ops/tms-system-category-preflight.sql',import.meta.url),'utf8')
      .replaceAll("'public'",`'${schema}'`).replaceAll('public.',schema+'.').replace('pg_catalog, public','pg_catalog, '+schema);
    await db.query(preflight);
    const postflight=readFileSync(new URL('../ops/tms-system-category-postflight.sql',import.meta.url),'utf8')
      .replaceAll("'public'",`'${schema}'`).replaceAll('public.',schema+'.').replace('pg_catalog, public','pg_catalog, '+schema);
    await db.query(postflight);
    mkdirSync('generated-artifacts/tms-production-migration-review',{recursive:true});
    writeFileSync('generated-artifacts/tms-production-migration-review/synthetic-preservation.json',JSON.stringify({environment:'temporary localhost PostgreSQL fixture; not production',migrationSha256:createHash('sha256').update(migration).digest('hex'),elapsedMs,lockTimeoutAbortVerified:true,originalTables:Object.fromEntries(Object.entries(snapshot).map(([table,saved])=>[table,{rows:saved.rows.length,sha256:digest(saved.rows)}])),existingRoleMembershipsAndAclsUnchanged:true,existingTriggersUnchanged:true,attachmentBytesUnchanged:true,isaacAccount:'synthetic existing active ID 21; not production identity evidence',repeatInstallationPreservesAdminMapping:true,readOnlyOperatorQueriesValidated:true,readOnlyPreflightWorksBeforeMigration:true},null,2)+'\n');
  }finally{
    await blocker.query('ROLLBACK').catch(()=>{});await db.query('ROLLBACK').catch(()=>{});
    await db.query('SET search_path=public');await db.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await db.query('DROP ROLE IF EXISTS routing_review_web,routing_review_backup');
    blocker.release();db.release();
  }
});
