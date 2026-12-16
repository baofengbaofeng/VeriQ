CREATE TABLE IF NOT EXISTS attempt_sources (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Evidence capture identity',
    workspace_id BIGINT NOT NULL COMMENT 'Workspace scope',
    attempt_id BIGINT NOT NULL COMMENT 'Single execution attempt',
    connection_id BIGINT NOT NULL COMMENT 'Configured source',
    connection_revision BIGINT NOT NULL COMMENT 'Frozen source revision',
    state VARCHAR(16) NOT NULL COMMENT 'WAITING, READING, READY or FAILED',
    lease_key VARCHAR(45) NULL COMMENT 'Fences concurrent log readers',
    evidence JSON NULL COMMENT 'Commit metadata or scoped log records',
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'System capture',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Activation time UTC',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'System capture',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Last capture change UTC',
    UNIQUE KEY uq_attempt_source(workspace_id,attempt_id,connection_id),
    KEY ix_capture_work(state,updated_at,id),
    CONSTRAINT fk_attempt_source_attempt FOREIGN KEY(workspace_id,attempt_id) REFERENCES attempts(workspace_id,id),
    CONSTRAINT fk_attempt_source_connection FOREIGN KEY(workspace_id,connection_id) REFERENCES evidence_connections(workspace_id,id),
    CHECK (state IN ('WAITING','READING','READY','FAILED'))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Per-attempt Git and log evidence';
