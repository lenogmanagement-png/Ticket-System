// Read-only activation guard; never installs or changes database objects.
export async function verifyCapaProtections(database, { allowMissing = false, counterRequired = true } = {}) {
  const names = [...(counterRequired ? ['capa_counter'] : []),'capa_records','capa_actions','capa_comments','capa_events','capa_receipts'];
  const rows = await database.prepare(`SELECT c.relname,t.tgname,t.tgtype,t.tgenabled,t.tgnargs,
    t.tgqual IS NULL AS unconditional,t.tgattr::text AS columns,p.proname,p.prosrc,p.prosecdef,
    pn.nspname AS function_schema,l.lanname,
    (SELECT attnum::text FROM pg_attribute WHERE attrelid=c.oid AND attname='capa_no' AND NOT attisdropped) AS number_column
    FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_proc p ON p.oid=t.tgfoid JOIN pg_namespace pn ON pn.oid=p.pronamespace
    JOIN pg_language l ON l.oid=p.prolang
    WHERE n.nspname='public' AND c.relname IN (${names.map(() => '?').join(',')}) AND NOT t.tgisinternal`).all(...names);
  const retain = "BEGIN RAISE EXCEPTION 'CAPA records and audit history are retained' USING ERRCODE = '23514'; END;";
  const immutable = "BEGIN IF NEW.capa_no IS DISTINCT FROM OLD.capa_no THEN RAISE EXCEPTION 'CAPA numbers are immutable' USING ERRCODE = '23514'; END IF; RETURN NEW; END;";
  const normalize = source => source.trim().replace(/\s+/g,' ');
  const expected = names.flatMap(table => [[table,'capa_no_delete',11,'capa_pg_retain',retain], [table,'capa_no_truncate',34,'capa_pg_retain',retain]]);
  expected.push(['capa_events','capa_events_append_only',19,'capa_pg_retain',retain], ['capa_records','capa_number_immutable',19,'capa_pg_number_immutable',immutable]);
  const matches = (row, [table,name,type,fn,body]) =>
    row.relname===table && row.tgname===name && row.tgtype===type && ['O','A'].includes(row.tgenabled)
    && row.tgnargs===0 && row.unconditional && row.function_schema==='public' && row.proname===fn
    && row.lanname==='plpgsql' && !row.prosecdef && normalize(row.prosrc)===body
    && row.columns===(name==='capa_number_immutable' ? row.number_column : '');
  const missing = expected.filter(item => !rows.some(row => matches(row,item)));
  if ((!allowMissing && missing.length) || rows.some(row => !expected.some(item => matches(row,item)))) {
    throw new Error('Native CAPA retention, immutable-number and audit protections must be installed and enabled.');
  }
  return { installed: rows.length, missing: missing.map(([table,name]) => `${table}.${name}`) };
}
