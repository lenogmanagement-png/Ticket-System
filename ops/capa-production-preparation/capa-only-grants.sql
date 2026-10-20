-- REVIEW CANDIDATE ONLY. Existing runtime/backup roles; no role/password creation.
-- This changes only privileges on new CAPA objects, never Ticketing/auth grants.
\set ON_ERROR_STOP on
\if :{?capa_production_approved}
\else
  \quit 1
\endif
\if :capa_production_approved
\else
  \quit 1
\endif
\if :{?capa_app_role}
\else
  \quit 1
\endif
\if :{?capa_backup_role}
\else
  \quit 1
\endif
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
-- Runtime already needs SELECT on existing Management users for CAPA identity joins.
-- Do not add or alter that permission here; preflight must verify it separately.
GRANT SELECT ON public.capa_counter, public.capa_records, public.capa_actions,
  public.capa_comments, public.capa_events, public.capa_receipts
  TO :"capa_app_role", :"capa_backup_role";
GRANT INSERT ON public.capa_records, public.capa_actions, public.capa_comments,
  public.capa_events, public.capa_receipts TO :"capa_app_role";
GRANT UPDATE ON public.capa_counter, public.capa_records, public.capa_actions TO :"capa_app_role";
GRANT USAGE, SELECT ON SEQUENCE public.capa_records_id_seq, public.capa_actions_id_seq,
  public.capa_comments_id_seq, public.capa_events_id_seq TO :"capa_app_role";
GRANT SELECT ON SEQUENCE public.capa_records_id_seq, public.capa_actions_id_seq,
  public.capa_comments_id_seq, public.capa_events_id_seq TO :"capa_backup_role";
-- No DELETE, TRUNCATE, schema ownership, account writes or event updates are granted.
COMMIT;
