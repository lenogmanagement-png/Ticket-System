-- Explicit account protection; run once inside a reviewed maintenance transaction.
-- This is not a startup migration. The identity must match the preserved account.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.users WHERE id = 13
      AND created_at = '2026-10-06 06:27:43' AND role = 'admin'
      AND status = 'active' AND deleted_at IS NULL) THEN
    RAISE EXCEPTION 'Permanent Admin identity or access does not match; no protection installed';
  END IF;
END; $$;

CREATE FUNCTION public.lenog_protect_permanent_admin() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    RAISE EXCEPTION 'Users cannot be truncated: a permanent Admin must be retained';
  END IF;
  IF OLD.id = 13 AND OLD.created_at = '2026-10-06 06:27:43' THEN
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION 'Permanent Admin access cannot be removed';
    END IF;
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.created_at IS DISTINCT FROM OLD.created_at
        OR NEW.role IS DISTINCT FROM 'admin' OR NEW.status IS DISTINCT FROM 'active'
        OR NEW.deleted_at IS NOT NULL THEN
      RAISE EXCEPTION 'Permanent Admin identity, role and access must be retained';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER lenog_permanent_admin BEFORE UPDATE OR DELETE ON public.users
  FOR EACH ROW EXECUTE FUNCTION public.lenog_protect_permanent_admin();
CREATE TRIGGER lenog_permanent_admin_no_truncate BEFORE TRUNCATE ON public.users
  FOR EACH STATEMENT EXECUTE FUNCTION public.lenog_protect_permanent_admin();
