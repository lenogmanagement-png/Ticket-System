-- Read-only post-repair check. Expected: all five business counts=0,
-- counter_rows=1, singleton=1, next_number=1, retention=12, immutable=1,
-- audit=1, functions=2, enabled_triggers=14. Ticket count baseline reported: 33.
-- This does not activate CAPA or modify records/settings/permissions.
WITH triggers AS (
  SELECT tgname,tgfoid,tgtype,tgenabled FROM pg_catalog.pg_trigger
  WHERE NOT tgisinternal AND tgrelid IN ('public.capa_counter'::regclass,
    'public.capa_records'::regclass,'public.capa_actions'::regclass,
    'public.capa_comments'::regclass,'public.capa_events'::regclass,
    'public.capa_receipts'::regclass)
)
SELECT
  (SELECT count(*) FROM public.capa_records) AS records,
  (SELECT count(*) FROM public.capa_actions) AS actions,
  (SELECT count(*) FROM public.capa_comments) AS comments,
  (SELECT count(*) FROM public.capa_events) AS events,
  (SELECT count(*) FROM public.capa_receipts) AS receipts,
  (SELECT count(*) FROM public.capa_counter) AS counter_rows,
  (SELECT singleton FROM public.capa_counter) AS singleton,
  (SELECT next_number FROM public.capa_counter) AS next_number,
  (SELECT count(*) FROM triggers WHERE tgname IN ('capa_no_delete','capa_no_truncate') AND tgenabled='O'
    AND tgfoid='public.capa_pg_retain()'::regprocedure AND tgtype IN (11,34)) AS retention,
  (SELECT count(*) FROM triggers WHERE tgname='capa_number_immutable' AND tgenabled='O'
    AND tgfoid='public.capa_pg_number_immutable()'::regprocedure AND tgtype=19) AS immutable,
  (SELECT count(*) FROM triggers WHERE tgname='capa_events_append_only' AND tgenabled='O'
    AND tgfoid='public.capa_pg_retain()'::regprocedure AND tgtype=19) AS audit,
  (SELECT count(*) FROM pg_catalog.pg_proc WHERE oid IN ('public.capa_pg_retain()'::regprocedure,
    'public.capa_pg_number_immutable()'::regprocedure)) AS functions,
  (SELECT count(*) FROM triggers WHERE tgenabled='O') AS enabled_triggers,
  (SELECT count(*) FROM public.tickets) AS tickets;
