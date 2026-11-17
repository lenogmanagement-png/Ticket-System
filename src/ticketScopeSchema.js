// Used only after the existing category schema and users.ticketing_scope exist.
// Does not change shared roles, passwords, historical tickets or other systems.
export const TICKET_SCOPE_CONFIGURATION_SQL = `
UPDATE users SET ticketing_scope = 'super_admin'
WHERE role = 'admin' AND ticketing_scope = 'legacy' AND LOWER(email) <> 'isaac@lenog.com.my';
UPDATE users SET ticketing_scope = 'system_focal'
WHERE (ticketing_scope = 'legacy' AND id IN (SELECT primary_focal_id FROM system_categories UNION SELECT backup_focal_id FROM system_categories))
  OR LOWER(email) = 'isaac@lenog.com.my';
`;
