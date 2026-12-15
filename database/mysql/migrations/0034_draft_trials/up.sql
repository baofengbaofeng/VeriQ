ALTER TABLE runs MODIFY publication_id BIGINT NULL COMMENT 'Published target, absent for draft trials';
ALTER TABLE jobs MODIFY publication_id BIGINT NULL COMMENT 'Published case, absent for draft trials';
ALTER TABLE execution_bindings MODIFY case_version BIGINT NULL COMMENT 'Published editor case, absent for draft trials';

CREATE TABLE IF NOT EXISTS draft_trials (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Draft trial identity',
    workspace_id BIGINT NOT NULL COMMENT 'Workspace boundary',
    run_id BIGINT NOT NULL UNIQUE COMMENT 'Debug run',
    runtime_id BIGINT NOT NULL COMMENT 'Selected device',
    resource_id BIGINT NOT NULL COMMENT 'Source case',
    validation_id BIGINT NOT NULL COMMENT 'Successful validation of the draft',
    public_id VARCHAR(45) NOT NULL COMMENT 'Candidate case version',
    title VARCHAR(200) NOT NULL COMMENT 'Frozen case title',
    script MEDIUMTEXT NOT NULL COMMENT 'Validated execution snapshot',
    digest BINARY(32) NOT NULL COMMENT 'Snapshot SHA-256',
    resource_key VARCHAR(200) NULL COMMENT 'Exclusive write key',
    timeout_ms INT NOT NULL COMMENT 'Execution deadline in milliseconds',
    engine VARCHAR(100) NOT NULL COMMENT 'Compiler engine',
    cancelled TINYINT NOT NULL DEFAULT 0 COMMENT 'Cancellation requested' CHECK(cancelled IN (0,1)),
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retired' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Draft validator who requested execution',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time UTC',
    updated_by BIGINT NOT NULL COMMENT 'Last editor',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Update time UTC',
    CONSTRAINT fk_draft_trial_run FOREIGN KEY(workspace_id,run_id) REFERENCES runs(workspace_id,id),
    CONSTRAINT fk_draft_trial_device FOREIGN KEY(workspace_id,runtime_id) REFERENCES runtimes(workspace_id,id),
    CONSTRAINT fk_draft_trial_proof FOREIGN KEY(workspace_id,resource_id,validation_id) REFERENCES draft_validations(workspace_id,resource_id,id),
    CONSTRAINT fk_draft_trial_actor FOREIGN KEY(created_by) REFERENCES accounts(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Isolated draft execution without publication or release eligibility';
