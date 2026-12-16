ALTER TABLE attempts ADD COLUMN closed_at DATETIME(6) NULL COMMENT 'First transition to CLOSED in UTC, unknown for legacy attempts';
