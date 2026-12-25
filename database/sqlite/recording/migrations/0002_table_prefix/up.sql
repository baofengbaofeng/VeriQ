ALTER TABLE recording_drafts RENAME TO veriq_recording_drafts;
ALTER TABLE recording_migrations RENAME TO veriq_recording_migrations;
ALTER TABLE recording_migration_issues RENAME TO veriq_recording_migration_issues;
PRAGMA user_version=2;
