ALTER TABLE jobs
    ADD COLUMN minimum_isolation TINYINT NOT NULL DEFAULT 1 COMMENT 'Minimum permitted worker isolation level for every attempt' AFTER debug,
    ADD CONSTRAINT chk_job_minimum_isolation CHECK (minimum_isolation BETWEEN 1 AND 4);
ALTER TABLE attempts
    ADD COLUMN isolation_level TINYINT NOT NULL DEFAULT 1 COMMENT 'Worker isolation level bound at claim' AFTER capacity,
    ADD CONSTRAINT chk_attempt_isolation_level CHECK (isolation_level BETWEEN 1 AND 4);
