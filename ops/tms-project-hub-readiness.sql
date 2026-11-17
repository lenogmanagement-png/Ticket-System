-- READ ONLY. Run after tms-system-category-preflight.sql confirms required objects.
-- Use the verified Production database and separately verify the actual web role.
-- No account, mapping, permission or historical ticket changes.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '10s';
SET LOCAL lock_timeout = '2s';
SET LOCAL search_path = pg_catalog, public;
SELECT current_database() AS inspected_database, current_user AS inspection_role,
       current_setting('transaction_read_only') AS inspection_is_read_only;

SELECT id,name,email,role,status,deleted_at,ticketing_scope
FROM public.users WHERE lower(email)='isaac@lenog.com.my' ORDER BY id;

WITH isaac AS (
  SELECT id FROM public.users WHERE lower(email)='isaac@lenog.com.my'
  AND status='active' AND deleted_at IS NULL
)
SELECT c.id,c.name,c.active,c.primary_focal_id,p.email AS primary_email,
       p.status AS primary_status,p.ticketing_scope AS primary_scope,c.default_queue,
       (SELECT count(*)=1 FROM isaac) AS unique_active_isaac,
       (SELECT count(*)=1 FROM isaac) AND c.primary_focal_id IN (SELECT id FROM isaac)
         AND c.active=1 AS primary_matches_active_isaac
FROM public.system_categories c LEFT JOIN public.users p ON p.id=c.primary_focal_id
WHERE c.id='project-hub';

WITH isaac AS (
  SELECT min(id) AS id FROM public.users WHERE lower(email)='isaac@lenog.com.my'
  AND status='active' AND deleted_at IS NULL HAVING count(*)=1
)
SELECT count(*) AS classified_project_hub_tickets,
       count(*) FILTER (WHERE t.assigned_to=u.id) AS assigned_to_active_isaac,
       count(*) FILTER (WHERE t.assigned_to IS NULL) AS unassigned,
       count(*) FILTER (WHERE t.assigned_to IS NOT NULL AND a.id IS NULL) AS broken_assignee_references
FROM public.tickets t
LEFT JOIN isaac u ON true
LEFT JOIN public.users a ON a.id=t.assigned_to
WHERE t.system_category_id='project-hub';

SELECT id,name,role,ticketing_scope FROM public.users
WHERE role='admin' AND ticketing_scope='super_admin' AND status='active'
AND deleted_at IS NULL AND lower(email)<>'isaac@lenog.com.my' ORDER BY id;

SELECT id,status,system_category_id,assigned_to,routing_queue FROM public.tickets WHERE id=58;
COMMIT;
