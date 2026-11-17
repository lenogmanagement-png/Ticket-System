-- Run offline as the owner after creating dedicated roles and setting their
-- passwords through the provider secret manager. Replace the two role names if
-- necessary. Neither role owns tables, schemas or functions.
DO $$ BEGIN EXECUTE format('GRANT CONNECT ON DATABASE %I TO lenog_app, lenog_backup', current_database()); END; $$;
GRANT USAGE ON SCHEMA public TO lenog_app, lenog_backup;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO lenog_app, lenog_backup;
GRANT SELECT, USAGE ON ALL SEQUENCES IN SCHEMA public TO lenog_app;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO lenog_backup;
GRANT INSERT, UPDATE ON system_categories, ticket_notifications, ticket_notification_preferences, users, tickets, sessions, login_attempts TO lenog_app;
GRANT INSERT ON system_category_events, ticket_events, ticket_comments, ticket_attachments, sso_identities, submission_receipts TO lenog_app;
GRANT DELETE ON sessions, login_attempts TO lenog_app;
GRANT INSERT ON backup_runs TO lenog_backup;
GRANT USAGE ON SEQUENCE backup_runs_id_seq TO lenog_backup;
