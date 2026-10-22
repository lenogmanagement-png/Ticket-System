-- Standalone LENOG CAPA partial-initialization repair. REVIEW ONLY.
-- Separate Production approval required for THIS file/hash; prior installer
-- approval does not authorize this repair. No Production execution in preparation.
-- Paste the whole file as ONE atomic SQL Console statement, without psql commands.
-- Requires six unchanged, empty native tables and unused identity sequences.
-- Adds only the initial counter and missing native protection functions/triggers.
-- No table DDL, grants, Development data, OPS dependency, activation or publishing.
DO $capa_repair$
DECLARE
  names text[] := ARRAY['capa_counter','capa_records','capa_actions','capa_comments','capa_events','capa_receipts'];
  table_name text;
  sequence_name text;
  actual jsonb;
  occupied boolean;
  sequence_value bigint;
  sequence_called boolean;
  f record;
BEGIN
  PERFORM set_config('search_path', 'pg_catalog,public', true);
  PERFORM set_config('lock_timeout', '5s', true);
  PERFORM set_config('statement_timeout', '30s', true);
  IF NOT pg_try_advisory_xact_lock(hashtextextended('native-capa-schema',0)) THEN
    RAISE EXCEPTION 'Another CAPA schema operation is active';
  END IF;
  IF (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relname=ANY(names) AND c.relkind='r' AND c.relpersistence='p') <> 6 THEN
    RAISE EXCEPTION 'Six existing permanent native CAPA tables required; nothing will be reinstalled';
  END IF;
  -- CAPA-only locks prevent concurrent data/DDL changes between checks and repair.
  -- No explicit lock or DML on users, Ticketing, attachments or sessions.
  LOCK TABLE public.capa_counter,public.capa_records,public.capa_actions,
    public.capa_comments,public.capa_events,public.capa_receipts IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid=ANY(
        ARRAY['public.capa_counter'::regclass,'public.capa_records'::regclass,
        'public.capa_actions'::regclass,'public.capa_comments'::regclass,
        'public.capa_events'::regclass,'public.capa_receipts'::regclass]) AND NOT tgisinternal)
    OR EXISTS (SELECT 1 FROM pg_rewrite WHERE ev_class=ANY(
        ARRAY['public.capa_counter'::regclass,'public.capa_records'::regclass,
        'public.capa_actions'::regclass,'public.capa_comments'::regclass,
        'public.capa_events'::regclass,'public.capa_receipts'::regclass]))
    OR EXISTS (SELECT 1 FROM pg_inherits WHERE inhrelid=ANY(
        ARRAY['public.capa_counter'::regclass,'public.capa_records'::regclass,
        'public.capa_actions'::regclass,'public.capa_comments'::regclass,
        'public.capa_events'::regclass,'public.capa_receipts'::regclass])) THEN
    RAISE EXCEPTION 'Conflicting CAPA triggers, rules or inheritance; review required';
  END IF;

  -- Exact catalog contract generated from schema/capa-postgres.sql (PostgreSQL 16).
  SELECT jsonb_build_object(
 'tables', (SELECT jsonb_agg(jsonb_build_array(c.relname,c.relkind,c.relpersistence,c.relrowsecurity,c.relforcerowsecurity,c.relispartition) ORDER BY c.relname)
   FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=ANY(names)),
 'columns', (SELECT jsonb_agg(jsonb_build_array(c.relname,a.attnum,a.attname,format_type(a.atttypid,a.atttypmod),a.attnotnull,a.attidentity,a.attgenerated,pg_get_expr(d.adbin,d.adrelid),a.attcollation::regcollation::text) ORDER BY c.relname,a.attnum)
   FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum
   WHERE n.nspname='public' AND c.relname=ANY(names) AND NOT a.attisdropped),
 'constraints', (SELECT jsonb_agg(jsonb_build_array(c.relname,k.conname,k.contype,k.convalidated,k.condeferrable,k.condeferred,pg_get_constraintdef(k.oid)) ORDER BY c.relname,k.conname)
   FROM pg_constraint k JOIN pg_class c ON c.oid=k.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=ANY(names)),
 'indexes', (SELECT jsonb_agg(jsonb_build_array(c.relname,x.relname,i.indisvalid,i.indisready,pg_get_indexdef(i.indexrelid)) ORDER BY c.relname,x.relname)
   FROM pg_index i JOIN pg_class c ON c.oid=i.indrelid JOIN pg_class x ON x.oid=i.indexrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relname=ANY(names)),
 'sequences', (SELECT jsonb_agg(jsonb_build_array(sequencename,data_type::text,start_value,min_value,max_value,increment_by,cycle,cache_size) ORDER BY sequencename)
   FROM pg_sequences WHERE schemaname='public' AND sequencename LIKE 'capa\_%' ESCAPE '\'),
 'relations', (SELECT jsonb_agg(c.relname ORDER BY c.relname) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND (c.relname LIKE 'capa\_%' ESCAPE '\' OR c.relname LIKE 'idx\_capa\_%' ESCAPE '\'))
) INTO actual;
  IF actual IS DISTINCT FROM $native_contract${"tables":[["capa_actions","r","p",false,false,false],["capa_comments","r","p",false,false,false],["capa_counter","r","p",false,false,false],["capa_events","r","p",false,false,false],["capa_receipts","r","p",false,false,false],["capa_records","r","p",false,false,false]],"columns":[["capa_actions",1,"id","integer",true,"d","",null,"-"],["capa_actions",2,"capa_id","integer",true,"","",null,"-"],["capa_actions",3,"description","text",true,"","",null,"\"default\""],["capa_actions",4,"assigned_to","integer",true,"","",null,"-"],["capa_actions",5,"due_date","date",true,"","",null,"-"],["capa_actions",6,"status","text",true,"","","'Pending'::text","\"default\""],["capa_actions",7,"progress","integer",true,"","","0","-"],["capa_actions",8,"completion_note","text",true,"","","''::text","\"default\""],["capa_actions",9,"created_at","text",true,"","","to_char(timezone('UTC'::text, CURRENT_TIMESTAMP), 'YYYY-MM-DD HH24:MI:SS'::text)","\"default\""],["capa_actions",10,"updated_at","text",true,"","","to_char(timezone('UTC'::text, CURRENT_TIMESTAMP), 'YYYY-MM-DD HH24:MI:SS'::text)","\"default\""],["capa_comments",1,"id","integer",true,"d","",null,"-"],["capa_comments",2,"capa_id","integer",true,"","",null,"-"],["capa_comments",3,"author_id","integer",true,"","",null,"-"],["capa_comments",4,"body","text",true,"","",null,"\"default\""],["capa_comments",5,"created_at","text",true,"","","to_char(timezone('UTC'::text, CURRENT_TIMESTAMP), 'YYYY-MM-DD HH24:MI:SS'::text)","\"default\""],["capa_counter",1,"singleton","smallint",true,"","",null,"-"],["capa_counter",2,"next_number","bigint",true,"","",null,"-"],["capa_events",1,"id","integer",true,"d","",null,"-"],["capa_events",2,"capa_id","integer",true,"","",null,"-"],["capa_events",3,"actor_id","integer",true,"","",null,"-"],["capa_events",4,"action","text",true,"","",null,"\"default\""],["capa_events",5,"before_json","text",false,"","",null,"\"default\""],["capa_events",6,"after_json","text",true,"","",null,"\"default\""],["capa_events",7,"note","text",true,"","","''::text","\"default\""],["capa_events",8,"created_at","text",true,"","","to_char(timezone('UTC'::text, CURRENT_TIMESTAMP), 'YYYY-MM-DD HH24:MI:SS'::text)","\"default\""],["capa_receipts",1,"user_id","integer",true,"","",null,"-"],["capa_receipts",2,"request_key","text",true,"","",null,"\"default\""],["capa_receipts",3,"operation","text",true,"","",null,"\"default\""],["capa_receipts",4,"payload_hash","text",true,"","",null,"\"default\""],["capa_receipts",5,"resource_id","integer",true,"","",null,"-"],["capa_records",1,"id","integer",true,"d","",null,"-"],["capa_records",2,"capa_no","text",true,"","",null,"\"default\""],["capa_records",3,"title","text",true,"","",null,"\"default\""],["capa_records",4,"description","text",true,"","",null,"\"default\""],["capa_records",5,"capa_type","text",true,"","",null,"\"default\""],["capa_records",6,"department","text",true,"","",null,"\"default\""],["capa_records",7,"date_issued","date",true,"","",null,"-"],["capa_records",8,"due_date","date",true,"","",null,"-"],["capa_records",9,"root_cause","text",true,"","","''::text","\"default\""],["capa_records",10,"status","text",true,"","","'Open'::text","\"default\""],["capa_records",11,"created_by","integer",true,"","",null,"-"],["capa_records",12,"version","integer",true,"","","1","-"],["capa_records",13,"created_at","text",true,"","","to_char(timezone('UTC'::text, CURRENT_TIMESTAMP), 'YYYY-MM-DD HH24:MI:SS'::text)","\"default\""],["capa_records",14,"updated_at","text",true,"","","to_char(timezone('UTC'::text, CURRENT_TIMESTAMP), 'YYYY-MM-DD HH24:MI:SS'::text)","\"default\""]],"indexes":[["capa_actions","capa_actions_pkey",true,true,"CREATE UNIQUE INDEX capa_actions_pkey ON public.capa_actions USING btree (id)"],["capa_actions","idx_capa_actions_owner",true,true,"CREATE INDEX idx_capa_actions_owner ON public.capa_actions USING btree (assigned_to, capa_id)"],["capa_actions","idx_capa_actions_record",true,true,"CREATE INDEX idx_capa_actions_record ON public.capa_actions USING btree (capa_id, id)"],["capa_comments","capa_comments_pkey",true,true,"CREATE UNIQUE INDEX capa_comments_pkey ON public.capa_comments USING btree (id)"],["capa_comments","idx_capa_comments_record",true,true,"CREATE INDEX idx_capa_comments_record ON public.capa_comments USING btree (capa_id, id)"],["capa_counter","capa_counter_pkey",true,true,"CREATE UNIQUE INDEX capa_counter_pkey ON public.capa_counter USING btree (singleton)"],["capa_events","capa_events_pkey",true,true,"CREATE UNIQUE INDEX capa_events_pkey ON public.capa_events USING btree (id)"],["capa_events","idx_capa_events_record",true,true,"CREATE INDEX idx_capa_events_record ON public.capa_events USING btree (capa_id, id)"],["capa_receipts","capa_receipts_pkey",true,true,"CREATE UNIQUE INDEX capa_receipts_pkey ON public.capa_receipts USING btree (user_id, request_key)"],["capa_records","capa_records_capa_no_key",true,true,"CREATE UNIQUE INDEX capa_records_capa_no_key ON public.capa_records USING btree (capa_no)"],["capa_records","capa_records_pkey",true,true,"CREATE UNIQUE INDEX capa_records_pkey ON public.capa_records USING btree (id)"],["capa_records","idx_capa_owner",true,true,"CREATE INDEX idx_capa_owner ON public.capa_records USING btree (created_by, id DESC)"],["capa_records","idx_capa_status",true,true,"CREATE INDEX idx_capa_status ON public.capa_records USING btree (status, id DESC)"]],"relations":["capa_actions","capa_actions_id_seq","capa_actions_pkey","capa_comments","capa_comments_id_seq","capa_comments_pkey","capa_counter","capa_counter_pkey","capa_events","capa_events_id_seq","capa_events_pkey","capa_receipts","capa_receipts_pkey","capa_records","capa_records_capa_no_key","capa_records_id_seq","capa_records_pkey","idx_capa_actions_owner","idx_capa_actions_record","idx_capa_comments_record","idx_capa_events_record","idx_capa_owner","idx_capa_status"],"sequences":[["capa_actions_id_seq","integer",1,1,2147483647,1,false,1],["capa_comments_id_seq","integer",1,1,2147483647,1,false,1],["capa_events_id_seq","integer",1,1,2147483647,1,false,1],["capa_records_id_seq","integer",1,1,2147483647,1,false,1]],"constraints":[["capa_actions","capa_actions_assigned_to_fkey","f",true,false,false,"FOREIGN KEY (assigned_to) REFERENCES users(id)"],["capa_actions","capa_actions_capa_id_fkey","f",true,false,false,"FOREIGN KEY (capa_id) REFERENCES capa_records(id)"],["capa_actions","capa_actions_check","c",true,false,false,"CHECK ((((status = 'Completed'::text) AND (progress = 100) AND (length(completion_note) > 0)) OR ((status <> 'Completed'::text) AND (progress < 100))))"],["capa_actions","capa_actions_description_check","c",true,false,false,"CHECK (((length(description) >= 1) AND (length(description) <= 5000)))"],["capa_actions","capa_actions_pkey","p",true,false,false,"PRIMARY KEY (id)"],["capa_actions","capa_actions_progress_check","c",true,false,false,"CHECK (((progress >= 0) AND (progress <= 100)))"],["capa_actions","capa_actions_status_check","c",true,false,false,"CHECK ((status = ANY (ARRAY['Pending'::text, 'In Progress'::text, 'Completed'::text])))"],["capa_comments","capa_comments_author_id_fkey","f",true,false,false,"FOREIGN KEY (author_id) REFERENCES users(id)"],["capa_comments","capa_comments_body_check","c",true,false,false,"CHECK (((length(body) >= 1) AND (length(body) <= 5000)))"],["capa_comments","capa_comments_capa_id_fkey","f",true,false,false,"FOREIGN KEY (capa_id) REFERENCES capa_records(id)"],["capa_comments","capa_comments_pkey","p",true,false,false,"PRIMARY KEY (id)"],["capa_counter","capa_counter_next_number_check","c",true,false,false,"CHECK (((next_number > 0) AND (next_number <= '9007199254740991'::bigint)))"],["capa_counter","capa_counter_pkey","p",true,false,false,"PRIMARY KEY (singleton)"],["capa_counter","capa_counter_singleton_check","c",true,false,false,"CHECK ((singleton = 1))"],["capa_events","capa_events_actor_id_fkey","f",true,false,false,"FOREIGN KEY (actor_id) REFERENCES users(id)"],["capa_events","capa_events_capa_id_fkey","f",true,false,false,"FOREIGN KEY (capa_id) REFERENCES capa_records(id)"],["capa_events","capa_events_pkey","p",true,false,false,"PRIMARY KEY (id)"],["capa_receipts","capa_receipts_pkey","p",true,false,false,"PRIMARY KEY (user_id, request_key)"],["capa_receipts","capa_receipts_user_id_fkey","f",true,false,false,"FOREIGN KEY (user_id) REFERENCES users(id)"],["capa_records","capa_records_capa_no_key","u",true,false,false,"UNIQUE (capa_no)"],["capa_records","capa_records_capa_type_check","c",true,false,false,"CHECK ((capa_type = ANY (ARRAY['Corrective'::text, 'Preventive'::text])))"],["capa_records","capa_records_check","c",true,false,false,"CHECK ((due_date >= date_issued))"],["capa_records","capa_records_created_by_fkey","f",true,false,false,"FOREIGN KEY (created_by) REFERENCES users(id)"],["capa_records","capa_records_description_check","c",true,false,false,"CHECK (((length(description) >= 1) AND (length(description) <= 20000)))"],["capa_records","capa_records_pkey","p",true,false,false,"PRIMARY KEY (id)"],["capa_records","capa_records_status_check","c",true,false,false,"CHECK ((status = ANY (ARRAY['Open'::text, 'In Progress'::text, 'Pending Review'::text, 'Approved'::text, 'Closed'::text])))"],["capa_records","capa_records_title_check","c",true,false,false,"CHECK (((length(title) >= 1) AND (length(title) <= 200)))"],["capa_records","capa_records_version_check","c",true,false,false,"CHECK ((version > 0))"]]}$native_contract$::jsonb THEN
    RAISE EXCEPTION 'CAPA schema differs from reviewed native columns, constraints, indexes or sequences';
  END IF;
  FOREACH table_name IN ARRAY names LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I)',table_name) INTO occupied;
    IF occupied THEN RAISE EXCEPTION 'Unexpected existing CAPA data in %; repair refused',table_name; END IF;
  END LOOP;
  FOREACH table_name IN ARRAY ARRAY['capa_records','capa_actions','capa_comments','capa_events'] LOOP
    sequence_name := pg_get_serial_sequence('public.'||table_name,'id');
    IF sequence_name IS DISTINCT FROM 'public.'||table_name||'_id_seq' THEN
      RAISE EXCEPTION 'Unexpected CAPA identity sequence ownership';
    END IF;
    EXECUTE format('SELECT last_value,is_called FROM %s',sequence_name) INTO sequence_value,sequence_called;
    IF sequence_value <> 1 OR sequence_called THEN
      RAISE EXCEPTION 'Previously used CAPA identity sequence; no sequence will be reset';
    END IF;
  END LOOP;
  -- Reuse an existing function only when its complete executable contract matches.
  -- Never CREATE OR REPLACE: conflicting definitions/overloads are refused.
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='public' AND p.proname LIKE 'capa\_%' ESCAPE '\'
      AND p.proname NOT IN ('capa_pg_retain','capa_pg_number_immutable')) THEN
    RAISE EXCEPTION 'Unexpected CAPA function object';
  END IF;
  FOR f IN SELECT p.*,l.lanname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      JOIN pg_language l ON l.oid=p.prolang WHERE n.nspname='public' AND p.proname='capa_pg_retain' LOOP
    IF f.pronargs <> 0 OR f.prorettype <> 'pg_catalog.trigger'::regtype
      OR f.prokind <> 'f' OR f.lanname <> 'plpgsql' OR f.prosecdef OR f.proisstrict
      OR f.proleakproof OR f.provolatile <> 'v' OR f.proparallel <> 'u'
      OR f.proconfig IS NOT NULL OR f.prosupport <> 0
      OR btrim(f.prosrc) IS DISTINCT FROM btrim($expected_body$
BEGIN RAISE EXCEPTION 'CAPA records and audit history are retained' USING ERRCODE = '23514'; END;
$expected_body$) THEN
      RAISE EXCEPTION 'Conflicting native CAPA function capa_pg_retain';
    END IF;
  END LOOP;
  FOR f IN SELECT p.*,l.lanname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      JOIN pg_language l ON l.oid=p.prolang WHERE n.nspname='public' AND p.proname='capa_pg_number_immutable' LOOP
    IF f.pronargs <> 0 OR f.prorettype <> 'pg_catalog.trigger'::regtype
      OR f.prokind <> 'f' OR f.lanname <> 'plpgsql' OR f.prosecdef OR f.proisstrict
      OR f.proleakproof OR f.provolatile <> 'v' OR f.proparallel <> 'u'
      OR f.proconfig IS NOT NULL OR f.prosupport <> 0
      OR btrim(f.prosrc) IS DISTINCT FROM btrim($expected_body$
BEGIN
  IF NEW.capa_no IS DISTINCT FROM OLD.capa_no THEN
    RAISE EXCEPTION 'CAPA numbers are immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$expected_body$) THEN
      RAISE EXCEPTION 'Conflicting native CAPA function capa_pg_number_immutable';
    END IF;
  END LOOP;
  INSERT INTO public.capa_counter(singleton,next_number) VALUES (1,1);
  IF to_regprocedure('public.capa_pg_retain()') IS NULL THEN
    CREATE FUNCTION public.capa_pg_retain() RETURNS trigger LANGUAGE plpgsql AS $function_body$
BEGIN RAISE EXCEPTION 'CAPA records and audit history are retained' USING ERRCODE = '23514'; END;
$function_body$;
  END IF;
  IF to_regprocedure('public.capa_pg_number_immutable()') IS NULL THEN
    CREATE FUNCTION public.capa_pg_number_immutable() RETURNS trigger LANGUAGE plpgsql AS $function_body$
BEGIN
  IF NEW.capa_no IS DISTINCT FROM OLD.capa_no THEN
    RAISE EXCEPTION 'CAPA numbers are immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function_body$;
  END IF;
  FOREACH table_name IN ARRAY names LOOP
    EXECUTE format('CREATE TRIGGER capa_no_delete BEFORE DELETE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.capa_pg_retain()',table_name);
    EXECUTE format('CREATE TRIGGER capa_no_truncate BEFORE TRUNCATE ON public.%I FOR EACH STATEMENT EXECUTE FUNCTION public.capa_pg_retain()',table_name);
  END LOOP;
  CREATE TRIGGER capa_events_append_only BEFORE UPDATE ON public.capa_events
    FOR EACH ROW EXECUTE FUNCTION public.capa_pg_retain();
  CREATE TRIGGER capa_number_immutable BEFORE UPDATE OF capa_no ON public.capa_records
    FOR EACH ROW EXECUTE FUNCTION public.capa_pg_number_immutable();
  IF (SELECT count(*) FROM public.capa_counter WHERE singleton=1 AND next_number=1) <> 1
    OR (SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgenabled='O'
      AND tgrelid=ANY(ARRAY['public.capa_counter'::regclass,'public.capa_records'::regclass,
        'public.capa_actions'::regclass,'public.capa_comments'::regclass,
        'public.capa_events'::regclass,'public.capa_receipts'::regclass])) <> 14 THEN
    RAISE EXCEPTION 'CAPA repair postconditions failed; entire repair rolled back';
  END IF;
END;
$capa_repair$;
