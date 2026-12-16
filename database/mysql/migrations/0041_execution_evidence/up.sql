CREATE TABLE IF NOT EXISTS workspace_evidence_policies (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Policy identity',
    workspace_id BIGINT NOT NULL UNIQUE COMMENT 'Owning workspace',
    is_sensitive TINYINT NOT NULL DEFAULT 0 COMMENT 'Suppress raw business evidence' CHECK (is_sensitive IN (0,1)),
    revision BIGINT NOT NULL DEFAULT 1 COMMENT 'Optimistic write version',
    created_by BIGINT NOT NULL COMMENT 'Initial administrator',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created UTC',
    updated_by BIGINT NOT NULL COMMENT 'Last administrator',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated UTC',
    CONSTRAINT fk_evidence_policy_workspace FOREIGN KEY (workspace_id) REFERENCES workspaces(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Workspace test evidence sensitivity';

CREATE TABLE IF NOT EXISTS attempt_evidence_policies (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Capture decision identity',
    workspace_id BIGINT NOT NULL COMMENT 'Owning workspace',
    attempt_id BIGINT NOT NULL COMMENT 'Attempt that owns the snapshot',
    is_sensitive TINYINT NOT NULL COMMENT 'Frozen capture policy' CHECK (is_sensitive IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'System scheduler',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created UTC',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'System scheduler',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated UTC',
    UNIQUE KEY unq_attempt_policy (workspace_id,attempt_id),
    CONSTRAINT fk_attempt_policy FOREIGN KEY (workspace_id,attempt_id) REFERENCES attempts(workspace_id,id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Preserve the capture decision across claim retries';
