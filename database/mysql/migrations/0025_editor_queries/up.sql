CREATE TABLE IF NOT EXISTS editor_queries (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Temporary context number',
    workspace_id BIGINT NOT NULL COMMENT 'Workspace authorization boundary',
    public_id VARCHAR(45) NOT NULL COMMENT 'Private editor context UUID',
    kind VARCHAR(32) NOT NULL COMMENT 'Allowlisted projection',
    revision BIGINT NOT NULL COMMENT 'Atomic replacement revision',
    expires_at DATETIME(6) NOT NULL COMMENT 'Idle expiry in UTC',
    byte_count BIGINT NOT NULL COMMENT 'Quota cost of validated working copy',
    step_count INT NOT NULL COMMENT 'Original editor step count including steps without choices',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Only authorized editor',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Last editor',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated in UTC',
    UNIQUE (workspace_id,public_id),
    UNIQUE (workspace_id,id),
    INDEX editor_quota(created_by,expires_at),
    INDEX editor_sweep(expires_at),
    CONSTRAINT fk_editor_owner FOREIGN KEY(workspace_id,created_by) REFERENCES memberships(workspace_id,account_id),
    CHECK(kind IN ('DATASET_FIELDS','DATASET_ROWS','IMPORT_MAPPING','FORM_ROWS','MESSAGE_TABLE','V1_UNDECLARED_FIELDS','EDITOR_CHOICES')),
    CHECK(byte_count BETWEEN 0 AND 67108864 AND revision>0 AND step_count>=0 AND updated_by=created_by)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Private expiring editor table revisions';

CREATE TABLE IF NOT EXISTS editor_query_parts (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Working copy part number',
    workspace_id BIGINT NOT NULL COMMENT 'Owning workspace',
    query_id BIGINT NOT NULL COMMENT 'Private query context',
    first_position INT NOT NULL COMMENT 'First zero-based row position',
    entries JSON NOT NULL COMMENT 'Ordered rows with server-selected search terms',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Owner of snapshot',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Last editor',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated in UTC',
    UNIQUE(workspace_id,query_id,first_position),
    CONSTRAINT fk_editor_query FOREIGN KEY(workspace_id,query_id) REFERENCES editor_queries(workspace_id,id) ON DELETE CASCADE,
    CHECK(first_position>=0 AND JSON_TYPE(entries)='ARRAY' AND JSON_LENGTH(entries)>0)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Bounded ordered temporary table blocks';
