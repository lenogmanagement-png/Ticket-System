// Schema inspection is shared by startup and the read-only storage diagnostic.
// It never applies migrations or backfills records.
export const REQUIRED_COLUMNS = {
    users: ['id', 'name', 'email', 'password_hash', 'role', 'status', 'reviewed_by', 'reviewed_at', 'deleted_at', 'created_at', 'department', 'portal_user_id', 'portal_synced_at'],
    tickets: ['id', 'title', 'description', 'status', 'created_by', 'assigned_to', 'created_at', 'updated_at', 'location', 'department', 'category', 'priority', 'completed_at', 'completed_by', 'resolution_note'],
    ticket_events: ['id', 'ticket_id', 'action', 'from_status', 'to_status', 'actor_id', 'note', 'created_at'],
    ticket_comments: ['id', 'ticket_id', 'author_id', 'body', 'created_at'],
    ticket_attachments: ['ticket_id', 'name', 'mime_type', 'size', 'data'],
    sso_identities: ['issuer', 'sub', 'user_id', 'created_at'],
    sessions: ['sid', 'expires', 'data'],
  };

export function validateDatabaseSchema(db) {
  for (const [table, columns] of Object.entries(REQUIRED_COLUMNS)) {
    const present = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
    if (columns.some(column => !present.has(column))) {
      throw new Error(`Database schema is incompatible: ${table}. Startup refused without changing records or applying migrations.`);
    }
  }
}

// Operational tables are created only by explicit schema installation, never startup.
// Historical snapshots need only REQUIRED_COLUMNS so they remain valid import sources.
export const OPERATIONAL_COLUMNS = {
  submission_receipts: ['user_id', 'submission_key', 'payload_hash', 'ticket_id'],
  login_attempts: ['bucket', 'attempts', 'expires'],
};

// New runtime requirements stay separate so historical import sources remain valid.
export const ROUTING_COLUMNS = {
  users: ['ticketing_scope'],
  tickets: ['system_category_id', 'routing_queue'],
  system_categories: ['id', 'name', 'active', 'primary_focal_id', 'backup_focal_id', 'default_queue'],
  system_category_events: ['id', 'category_id', 'actor_id', 'before_config', 'after_config', 'created_at'],
  ticket_notifications: ['id', 'user_id', 'ticket_id', 'event_id', 'kind', 'message', 'read_at', 'created_at'],
  ticket_notification_preferences: ['user_id', 'assignment', 'status'],
};
