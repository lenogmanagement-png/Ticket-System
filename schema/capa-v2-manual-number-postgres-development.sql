-- Apply explicitly to a verified Development target only, inside a transaction.
DROP INDEX IF EXISTS public.idx_capa_v2_number_key;
CREATE UNIQUE INDEX idx_capa_v2_number_key ON public.capa_v2_records
((CASE WHEN capa_no ~ '^[0-9]+$' THEN 'official:' || ltrim(capa_no,'0') WHEN capa_no ~ '^CAPA-(V2-)?[0-9]+$' THEN 'historical:' || ltrim(regexp_replace(capa_no, '^CAPA-(V2-)?', ''), '0') ELSE 'reference:' || capa_no END));
CREATE OR REPLACE FUNCTION public.capa_v2_pg_number_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.capa_no IS DISTINCT FROM OLD.capa_no AND (OLD.status <> 'Draft' OR (OLD.capa_no NOT LIKE 'DRAFT-%' AND OLD.capa_no !~ '^[0-9]+$')) THEN
  RAISE EXCEPTION 'Finalized CAPA numbers are immutable' USING ERRCODE = '23514';
 END IF;
 RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS capa_v2_number_immutable ON public.capa_v2_records;
CREATE TRIGGER capa_v2_number_immutable BEFORE UPDATE OF capa_no ON public.capa_v2_records FOR EACH ROW EXECUTE FUNCTION public.capa_v2_pg_number_immutable();
DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.capa_v2_records'::regclass AND conname='capa_v2_number_required') THEN
  ALTER TABLE public.capa_v2_records ADD CONSTRAINT capa_v2_number_required CHECK (status = 'Draft' OR capa_no NOT LIKE 'DRAFT-%');
 END IF;
END $$;
