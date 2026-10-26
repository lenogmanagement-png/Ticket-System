-- Development-only manual numbering. No business rows or references are rewritten.
CREATE UNIQUE INDEX IF NOT EXISTS idx_capa_v2_number_key ON capa_v2_records((CASE WHEN capa_no GLOB 'CAPA-V2-[0-9]*' THEN ltrim(substr(capa_no,9),'0') WHEN capa_no GLOB 'CAPA-[0-9]*' THEN ltrim(substr(capa_no,6),'0') WHEN capa_no <> '' AND capa_no NOT GLOB '*[^0-9]*' THEN ltrim(capa_no,'0') ELSE capa_no END));
DROP TRIGGER IF EXISTS capa_v2_number_immutable;
CREATE TRIGGER capa_v2_number_immutable BEFORE UPDATE OF capa_no ON capa_v2_records
WHEN NEW.capa_no != OLD.capa_no AND OLD.status != 'Draft'
BEGIN SELECT RAISE(ABORT, 'Finalized CAPA numbers are immutable'); END;
CREATE TRIGGER IF NOT EXISTS capa_v2_number_required_insert BEFORE INSERT ON capa_v2_records
WHEN NEW.status != 'Draft' AND NEW.capa_no LIKE 'DRAFT-%'
BEGIN SELECT RAISE(ABORT, 'A CAPA number is required for submission'); END;
CREATE TRIGGER IF NOT EXISTS capa_v2_number_required_submit BEFORE UPDATE OF status ON capa_v2_records
WHEN NEW.status != 'Draft' AND NEW.capa_no LIKE 'DRAFT-%'
BEGIN SELECT RAISE(ABORT, 'A CAPA number is required for submission'); END;
