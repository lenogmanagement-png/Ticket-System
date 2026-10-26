const writableColumns = {
  records: new Set(['title','description','capa_type','department','date_issued','due_date','root_cause','status','version','updated_at']),
  actions: new Set(['description','assigned_to','due_date','status','progress','completion_note','evidence_url','evidence_exception','updated_at','proposal_state','proposed_personnel','proposed_due_date']),
  counter: new Set(['next_number']),
};

// Enforce retention and immutable identities even if platform schema publishing
// does not propagate custom triggers. Event/comment/receipt tables are append-only.
export function assertCapaV2Statement(sql) {
  const plain = sql.replace(/'(?:''|[^'])*'/g, "''");
  if (/[;]|--|\/\*/.test(plain)) throw new Error('CAPA V2 permits one parameterized statement.');
  if (/^\s*SELECT\b/i.test(plain)) return;
  if (/^\s*INSERT\s+INTO\s+capa_v2_(records|actions|comments|events|receipts|report_details|action_types|issued_reports)\s*\(\s*\w+(?:\s*,\s*\w+)*\s*\)\s*VALUES\s*\(\s*\?(?:\s*,\s*\?)*\s*\)\s*$/i.test(plain)) return;
  // Restrict this new write to Drafts even on portable schemas without triggers.
  if (sql === "UPDATE capa_v2_records SET capa_no=? WHERE id=? AND status='Draft'") return;
  // Explicit, one-way Administrator classification; generic test-flag updates remain forbidden.
  if (/^UPDATE capa_v2_records SET is_test_data = 1 WHERE id = \? AND is_test_data = 0$/.test(plain)) return;
  if (/^\s*UPDATE capa_v2_report_details SET fields_json\s*=\s*\? WHERE capa_id\s*=\s*\?\s*$/i.test(plain)) return;
  if (/^\s*UPDATE capa_v2_action_types SET action_type\s*=\s*\? WHERE action_id\s*=\s*\?\s*$/i.test(plain)) return;
  const update = plain.match(/^\s*UPDATE\s+capa_v2_(records|actions|counter)\s+SET\s+([\s\S]+?)\s+WHERE\s+(?:id\s*=\s*\?|singleton\s*=\s*1)\s*$/i);
  if (update) {
    const assignments = update[2].split(',').map(value => value.match(/^\s*(\w+)\s*=\s*(?:\?|''|datetime\(''\)|version\s*\+\s*1|next_number\s*\+\s*1)\s*$/i));
    if (assignments.length && assignments.every(match => match && writableColumns[update[1].toLowerCase()].has(match[1].toLowerCase()))) return;
  }
  throw new Error('CAPA V2 retains records, immutable identities and append-only history; only approved V2 writes are permitted.');
}

// Shares the existing authenticated Management database, without a new identity
// store, connection URL, startup migration, or permission to write other modules.
export function capaV2Store(database) {
  return {
    kind: database.kind,
    prepare(sql) {
      assertCapaV2Statement(sql);
      const statement = database.prepare(sql);
      if (database.kind !== 'postgres' || !/^\s*INSERT\s+INTO\s+capa_v2_(records|actions|comments|events)\b/i.test(sql)) return statement;
      return { ...statement, run: async (...values) => {
        const result = await database.prepare(`${sql} RETURNING id`).get(...values);
        return { changes: 1, lastInsertRowid: result.id };
      } };
    },
    transaction: callback => database.transaction(callback),
  };
}

export async function capaV2Ready(db) {
  for (const [table, columns] of Object.entries({
    records: 'id,capa_no,title,description,capa_type,department,date_issued,due_date,root_cause,status,created_by,version,is_test_data,simulation_key,created_at,updated_at',
    actions: 'id,capa_id,description,assigned_to,due_date,status,progress,completion_note,evidence_url,evidence_exception,created_at,updated_at',
    comments: 'id,capa_id,author_id,body,created_at', events: 'id,capa_id,actor_id,action,before_json,after_json,note,created_at',
    receipts: 'user_id,request_key,operation,payload_hash,resource_id', counter: 'singleton,next_number',
  })) await db.prepare(`SELECT ${columns} FROM capa_v2_${table} LIMIT 0`).all();
  if (db.kind === 'postgres') {
    const rows = await db.prepare("SELECT c.relname,c.relpersistence,c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname LIKE 'capa_v2_%'").all();
    for (const name of ['records','actions','comments','events','receipts','counter']) {
      if (!rows.some(row => row.relname === `capa_v2_${name}` && row.relpersistence === 'p' && row.relkind === 'r')) throw new Error('CAPA V2 requires permanent logged tables.');
    }
  }
}
