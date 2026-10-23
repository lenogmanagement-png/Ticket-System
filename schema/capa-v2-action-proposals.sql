-- Additive CAPA-only upgrade. Apply explicitly to verified Development first.
-- Existing actions remain Assigned. No historical row content is rewritten.
ALTER TABLE public.capa_v2_actions ADD COLUMN IF NOT EXISTS proposal_state TEXT NOT NULL DEFAULT 'Assigned' CHECK (proposal_state IN ('Assigned','Proposed','Withdrawn'));
ALTER TABLE public.capa_v2_actions ADD COLUMN IF NOT EXISTS proposed_personnel TEXT NOT NULL DEFAULT '';
ALTER TABLE public.capa_v2_actions ADD COLUMN IF NOT EXISTS proposed_due_date TEXT NOT NULL DEFAULT '';
ALTER TABLE public.capa_v2_actions ADD COLUMN IF NOT EXISTS proposal_key TEXT NOT NULL DEFAULT '';
CREATE UNIQUE INDEX IF NOT EXISTS idx_capa_v2_proposal_key ON public.capa_v2_actions(capa_id, proposal_key) WHERE proposal_key <> '';
