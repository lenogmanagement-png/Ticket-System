import test from 'node:test';
import assert from 'node:assert/strict';
import { performanceApp, postgresAvailable } from './ticketPerformanceFixture.js';

test('PostgreSQL completion serializes competing writes and rolls status/resolution back when activity recording fails', {skip:!postgresAvailable,timeout:30000}, async t=>{
  const app=await performanceApp(t);
  const add=async status=>(await app.pool.query("INSERT INTO tickets(title,description,status,created_by) VALUES('Transaction verification','Temporary fixture',$1,2) RETURNING id",[status])).rows[0].id;
  const post=id=>fetch(`${app.origin}/api/tickets/${id}/complete`,{method:'POST',headers:{Cookie:app.cookie,'Content-Type':'application/json'},body:JSON.stringify({note:'Transaction resolution'})});
  const invalid=await add('Acknowledged');assert.equal((await post(invalid)).status,409);
  const race=await add('In Progress'),results=await Promise.all([post(race),post(race)]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
  assert.equal(Number((await app.pool.query("SELECT count(*) FROM ticket_events WHERE ticket_id=$1 AND action='complete'",[race])).rows[0].count),1);
  const rollback=await add('In Progress');
  await app.pool.query(`CREATE FUNCTION fixture_reject_completion_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.ticket_id=${rollback} AND NEW.action='complete' THEN RAISE EXCEPTION 'fixture audit unavailable'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER fixture_reject_event BEFORE INSERT ON ticket_events FOR EACH ROW EXECUTE FUNCTION fixture_reject_completion_event()`);
  assert.equal((await post(rollback)).status,500);
  const row=(await app.pool.query('SELECT status,completed_at,completed_by,resolution_note FROM tickets WHERE id=$1',[rollback])).rows[0];
  assert.deepEqual(row,{status:'In Progress',completed_at:null,completed_by:null,resolution_note:null});
  assert.equal(Number((await app.pool.query('SELECT count(*) FROM ticket_events WHERE ticket_id=$1',[rollback])).rows[0].count),0);
  assert.equal(Number((await app.pool.query('SELECT count(*) FROM tickets')).rows[0].count),1003);
});
