-- Keep one keyset cursor per device and supported capability combination.
-- Job IDs are positions, so removing a job must not remove a device's progress.
CREATE TABLE IF NOT EXISTS claim_progress (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Internal cursor identity',
    workspace_id BIGINT NOT NULL DEFAULT 0 COMMENT 'Owning workspace',
    runtime_id BIGINT NOT NULL DEFAULT 0 COMMENT 'Device serializing claims',
    isolation_level TINYINT NOT NULL DEFAULT 1 COMMENT 'Claim isolation' CHECK (isolation_level BETWEEN 1 AND 4),
    editor_enabled TINYINT NOT NULL DEFAULT 0 COMMENT 'Editor protocol supported' CHECK (editor_enabled IN (0,1)),
    after_job BIGINT NOT NULL DEFAULT 0 COMMENT 'Last position visited, exclusive',
    through_job BIGINT NOT NULL DEFAULT 0 COMMENT 'Fixed end of this pass, zero starts a new pass',
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'System scheduler',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created UTC',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'System scheduler',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)
        COMMENT 'Updated UTC',
    CHECK ((after_job=0 AND through_job=0) OR (after_job>0 AND after_job<through_job)),
    UNIQUE KEY unq_claim_progress (workspace_id,runtime_id,isolation_level,editor_enabled),
    CONSTRAINT fk_claim_progress_runtime FOREIGN KEY (workspace_id,runtime_id)
        REFERENCES runtimes(workspace_id,id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Bounded device claim progress within a fixed queue snapshot boundary';
