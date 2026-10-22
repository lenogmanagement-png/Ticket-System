// Explicit, repeatable CAPA-only operation; never invoked by startup.
// Fixed keys prevent duplicates. Existing simulations are retained, never reset.
export async function seedCapaV2TestData(db, actorId) {
  return db.transaction(async () => {
    if (db.kind === 'postgres') await db.prepare("SELECT pg_advisory_xact_lock(hashtextextended('capa-v2-test-data-60',0))").get();
    const actor = await db.prepare("SELECT id FROM users WHERE id=? AND role='admin' AND status='active' AND deleted_at IS NULL").get(actorId);
    if (!actor) throw Object.assign(new Error('An active System Administrator is required.'), { status:403 });
    let inserted = 0;
    for (let i=1; i<=60; i++) {
      const key = `lenog-capa-v2-test-${String(i).padStart(2,'0')}`;
      if (await db.prepare('SELECT id FROM capa_v2_records WHERE simulation_key=?').get(key)) continue;
      const closed = i > 40;
      const record = await db.prepare(`INSERT INTO capa_v2_records
        (capa_no,title,description,capa_type,department,date_issued,due_date,root_cause,status,created_by,is_test_data,simulation_key)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(`TEST-CAPA-V2-${String(i).padStart(3,'0')}`,
        `TEST DATA — simulated CAPA ${i}`, 'TEST DATA — synthetic training record; no real incident.',
        i%2 ? 'Corrective' : 'Preventive', 'TEST DATA', '2026-10-22','2026-11-22',
        'TEST DATA — simulated inspection finding', closed ? 'Closed' : 'Open',actorId,1,key);
      await db.prepare(`INSERT INTO capa_v2_actions(capa_id,description,assigned_to,due_date,status,progress,completion_note,evidence_exception)
        VALUES (?,?,?,?,?,?,?,?)`).run(record.lastInsertRowid,'TEST DATA — simulated corrective action',actorId,'2026-11-22',
        closed ? 'Completed' : 'Pending',closed ? 100 : 0,closed ? 'TEST DATA — simulated completion' : '',
        closed ? 'TEST DATA — synthetic closed example; no real evidence or approval asserted.' : '');
      await db.prepare('INSERT INTO capa_v2_events(capa_id,actor_id,action,before_json,after_json,note) VALUES (?,?,?,?,?,?)')
        .run(record.lastInsertRowid,actorId,'simulate',null,JSON.stringify({isTestData:true,status:closed?'Closed':'Open',simulationKey:key}),
          'TEST DATA — created explicitly by Administrator for training; not a real workflow approval.');
      inserted++;
    }
    return { inserted, total:60, message:'TEST DATA retained permanently until separately retired by the owner. Existing examples were not reset.' };
  })();
}
