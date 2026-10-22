-- NEW approval candidate; previous DO-block repair approval does not cover this file.
-- Run the complete batch once in Production SQL Console, only after approval.
-- Plain PostgreSQL transaction: no DO block, loops, table DDL, grants or data import.
-- Requires empty CAPA tables/counter and absent native protection functions/triggers.
-- Existing/conflicting objects fail rather than being replaced. On error ROLLBACK;
-- do not continue or enable CAPA. Expect COMMIT and returned singleton=1,next_number=1.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
LOCK TABLE public.capa_counter,public.capa_records,public.capa_actions,
  public.capa_comments,public.capa_events,public.capa_receipts IN SHARE ROW EXCLUSIVE MODE;

-- The sole data write. Unexpected CAPA data forces native singleton CHECK failure.
INSERT INTO public.capa_counter(singleton,next_number)
SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM public.capa_counter)
  AND NOT EXISTS (SELECT 1 FROM public.capa_records)
  AND NOT EXISTS (SELECT 1 FROM public.capa_actions)
  AND NOT EXISTS (SELECT 1 FROM public.capa_comments)
  AND NOT EXISTS (SELECT 1 FROM public.capa_events)
  AND NOT EXISTS (SELECT 1 FROM public.capa_receipts)
  THEN 1 ELSE 0 END, 1
RETURNING singleton,next_number;

CREATE FUNCTION public.capa_pg_retain() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''CAPA records and audit history are retained'' USING ERRCODE = ''23514''; END;';

CREATE FUNCTION public.capa_pg_number_immutable() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN
  IF NEW.capa_no IS DISTINCT FROM OLD.capa_no THEN
    RAISE EXCEPTION ''CAPA numbers are immutable'' USING ERRCODE = ''23514'';
  END IF;
  RETURN NEW;
END;';

CREATE TRIGGER capa_no_delete BEFORE DELETE ON public.capa_counter FOR EACH ROW EXECUTE FUNCTION public.capa_pg_retain();
CREATE TRIGGER capa_no_truncate BEFORE TRUNCATE ON public.capa_counter FOR EACH STATEMENT EXECUTE FUNCTION public.capa_pg_retain();
CREATE TRIGGER capa_no_delete BEFORE DELETE ON public.capa_records FOR EACH ROW EXECUTE FUNCTION public.capa_pg_retain();
CREATE TRIGGER capa_no_truncate BEFORE TRUNCATE ON public.capa_records FOR EACH STATEMENT EXECUTE FUNCTION public.capa_pg_retain();
CREATE TRIGGER capa_no_delete BEFORE DELETE ON public.capa_actions FOR EACH ROW EXECUTE FUNCTION public.capa_pg_retain();
CREATE TRIGGER capa_no_truncate BEFORE TRUNCATE ON public.capa_actions FOR EACH STATEMENT EXECUTE FUNCTION public.capa_pg_retain();
CREATE TRIGGER capa_no_delete BEFORE DELETE ON public.capa_comments FOR EACH ROW EXECUTE FUNCTION public.capa_pg_retain();
CREATE TRIGGER capa_no_truncate BEFORE TRUNCATE ON public.capa_comments FOR EACH STATEMENT EXECUTE FUNCTION public.capa_pg_retain();
CREATE TRIGGER capa_no_delete BEFORE DELETE ON public.capa_events FOR EACH ROW EXECUTE FUNCTION public.capa_pg_retain();
CREATE TRIGGER capa_no_truncate BEFORE TRUNCATE ON public.capa_events FOR EACH STATEMENT EXECUTE FUNCTION public.capa_pg_retain();
CREATE TRIGGER capa_no_delete BEFORE DELETE ON public.capa_receipts FOR EACH ROW EXECUTE FUNCTION public.capa_pg_retain();
CREATE TRIGGER capa_no_truncate BEFORE TRUNCATE ON public.capa_receipts FOR EACH STATEMENT EXECUTE FUNCTION public.capa_pg_retain();
CREATE TRIGGER capa_events_append_only BEFORE UPDATE ON public.capa_events FOR EACH ROW EXECUTE FUNCTION public.capa_pg_retain();
CREATE TRIGGER capa_number_immutable BEFORE UPDATE OF capa_no ON public.capa_records FOR EACH ROW EXECUTE FUNCTION public.capa_pg_number_immutable();
COMMIT;
