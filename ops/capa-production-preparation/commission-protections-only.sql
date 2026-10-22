-- REVIEW CANDIDATE: separate approval required. No counter or operational data writes.
-- Two unchanged function definitions and fourteen unchanged trigger statements.
-- The one-time executor selects ONLY missing objects; conflicts stop execution.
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
