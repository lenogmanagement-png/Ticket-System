import test from 'node:test';
import assert from 'node:assert/strict';
import { databaseIdentity } from '../src/databaseIdentity.js';
import { assertCapaV2Target } from '../src/capa-v2/target.js';
import { postgresTarget } from '../src/postgresTarget.js';
import { assertCapaV2Statement } from '../src/capa-v2/store.js';
import { createCapaV2Runtime } from '../src/capa-v2/runtime.js';
import { capaV2App } from './capaV2Fixture.js';

const managed='postgresql://managed:secret@production.example/lenog?sslmode=require';
const other='postgresql://other:secret@external.example/ops?sslmode=verify-full';
const poolFor=(url,source='DATABASE_URL')=>({kind:'postgres',connectionIdentity:{source,fingerprint:databaseIdentity(url)}});

test('V2 target requires the existing pool to match managed Production without switching Ticketing',()=>{
  const env={NODE_ENV:'production',DATABASE_URL:managed};
  assert.doesNotThrow(()=>assertCapaV2Target(poolFor(managed),env));
  const same='postgres://rotated:different@production.example:5432/lenog?sslmode=verify-full';
  assert.doesNotThrow(()=>assertCapaV2Target(poolFor(same,'LENOG_DATABASE_URL'),{...env,LENOG_DATABASE_URL:same}));
  assert.throws(()=>assertCapaV2Target(poolFor(other),{...env,LENOG_DATABASE_URL:other}),{code:'CAPA_V2_DATABASE_TARGET_MISMATCH'});
  assert.equal(postgresTarget({...env,LENOG_DATABASE_URL:other,LENOG_LAUNCH_ID:'existing'},true).connectionString,other,'Ticketing selection is unchanged');
  assert.throws(()=>assertCapaV2Target(poolFor(other),env),{code:'CAPA_V2_DATABASE_TARGET_MISMATCH'});
  assert.throws(()=>assertCapaV2Target({kind:'sqlite'},env),{code:'CAPA_V2_POSTGRES_REQUIRED'});
  assert.throws(()=>assertCapaV2Target(poolFor(managed),{NODE_ENV:'production'}),{code:'CAPA_V2_MANAGED_TARGET_REQUIRED'});
  assert.throws(()=>assertCapaV2Target(poolFor(other),{NODE_ENV:'development',DATABASE_URL:managed,LENOG_DATABASE_URL:other}),{code:'CAPA_V2_DATABASE_TARGET_MISMATCH'});
  const override=managed+'&host=helium';
  assert.throws(()=>assertCapaV2Target(poolFor(override),{NODE_ENV:'production',DATABASE_URL:override}),{code:'CAPA_V2_DEVELOPMENT_TARGET_REFUSED'});
  const development='postgresql://dev:secret@helium/lenog';
  assert.throws(()=>assertCapaV2Target(poolFor(development),{NODE_ENV:'production',DATABASE_URL:development}),{code:'CAPA_V2_DEVELOPMENT_TARGET_REFUSED'});
});

test('target fingerprints follow pg query overrides and never expose credentials',()=>{
  assert.equal(databaseIdentity(managed),databaseIdentity('postgresql://new:rotated@production.example:5432/lenog'));
  assert.notEqual(databaseIdentity(managed),databaseIdentity(managed+'&host=external.example'));
  assert.notEqual(databaseIdentity(managed),databaseIdentity(managed.replace('/lenog','/ops')));
  assert.match(databaseIdentity(managed),/^[a-f0-9]{64}$/);
  assert.throws(()=>databaseIdentity('DO-NOT-LOG-THIS'),error=>!error.message.includes('DO-NOT-LOG'));
});

test('CAPA target mismatch is rejected before any query and does not close or replace Ticketing pool',async()=>{
  const env={...process.env};const logs=[];const original=console.error;
  try{
    process.env.NODE_ENV='production';process.env.DATABASE_URL=managed;process.env.LENOG_DATABASE_URL=other;
    console.error=value=>logs.push(value);
    let queries=0,closed=0;
    const router=await createCapaV2Runtime({...poolFor(other,'LENOG_DATABASE_URL'),prepare(){queries++;throw Error('unexpected');},close(){closed++;}});
    assert.ok(router);assert.equal(queries,0);assert.equal(closed,0);
    const output=logs.join('');assert.match(output,/CAPA_V2_DATABASE_TARGET_MISMATCH/);
    for(const secret of [managed,other,'production.example','external.example','secret','postgresql:'])assert.equal(output.includes(secret),false);
  }finally{
    console.error=original;
    for(const name of Object.keys(process.env))if(!(name in env))delete process.env[name];Object.assign(process.env,env);
  }
});

test('V2 write boundary retains identities and audit history without custom database triggers',()=>{
  for(const sql of [
    'DELETE FROM capa_v2_records WHERE id=?','TRUNCATE capa_v2_records','DROP TABLE capa_v2_records',
    'UPDATE capa_v2_events SET note=? WHERE id=?','UPDATE capa_v2_comments SET body=? WHERE id=?',
    'UPDATE capa_v2_receipts SET resource_id=? WHERE user_id=?',
    'UPDATE capa_v2_records SET capa_no=? WHERE id=?','UPDATE capa_v2_records SET created_by=? WHERE id=?',
    'UPDATE capa_v2_records SET is_test_data=? WHERE id=?','UPDATE capa_v2_records SET simulation_key=? WHERE id=?',
    'UPDATE tickets SET status=? WHERE id=?','INSERT INTO users(name) VALUES (?)',
    'SELECT 1; DELETE FROM tickets',
    'UPDATE capa_v2_records SET title=?, "capa_no"=? WHERE id=?',
    'INSERT INTO capa_v2_events(id,note) VALUES (?,?) ON CONFLICT (id) DO UPDATE SET note=excluded.note',
  ]) assert.throws(()=>assertCapaV2Statement(sql),undefined,sql);
  for(const sql of ['SELECT * FROM capa_v2_records WHERE id=?',
    'INSERT INTO capa_v2_events(capa_id,actor_id,action,after_json) VALUES (?,?,?,?)',
    "UPDATE capa_v2_records SET version=version+1, updated_at=datetime('now') WHERE id = ?",
    'UPDATE capa_v2_records SET status=? WHERE id=?'])assert.doesNotThrow(()=>assertCapaV2Statement(sql),sql);
});

test('real SQLite Production misconfiguration disables CAPA while Ticketing and existing sessions continue',async t=>{
  const app=await capaV2App(t);await app.stop();
  await app.startV2({REPLIT_DEPLOYMENT:'1',DATABASE_URL:managed,LENOG_DATABASE_URL:other,SQLITE_STORAGE_MODE:'durable-single-instance'});
  assert.equal((await app.request('/config')).status,503);
  assert.equal((await fetch(app.origin+'/healthz')).status,200);
  assert.equal((await fetch(app.origin+'/api/auth/me',{headers:{Cookie:app.users.admin.cookie}})).status,200);
});
