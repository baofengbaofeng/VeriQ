ALTER TABLE manual_tests MODIFY COLUMN publication_id BIGINT NULL COMMENT 'Optional frozen case version';

CREATE TABLE IF NOT EXISTS manual_sources (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Assignment receipt number',
    workspace_id BIGINT NOT NULL COMMENT 'Owning workspace',
    request_id VARCHAR(45) NOT NULL COMMENT 'Client submission identifier',
    input_hash BINARY(32) NOT NULL COMMENT 'Canonical assignment digest',
    manual_id BIGINT NULL COMMENT 'Assigned task, set before commit',
    document_id BIGINT NULL COMMENT 'Frozen requirement revision',
    parent_id BIGINT NULL COMMENT 'Failed or blocked assignment under retest',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Assigning employee',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Issued in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Last writer',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated in UTC',
    UNIQUE (workspace_id,created_by,request_id),
    UNIQUE (workspace_id,manual_id),
    CONSTRAINT fk_ms_task FOREIGN KEY(workspace_id,manual_id) REFERENCES manual_tests(workspace_id,id),
    CONSTRAINT fk_ms_parent FOREIGN KEY(workspace_id,parent_id) REFERENCES manual_tests(workspace_id,id),
    CONSTRAINT fk_ms_document FOREIGN KEY(workspace_id,document_id) REFERENCES asset_versions(workspace_id,id),
    CONSTRAINT fk_ms_actor FOREIGN KEY(workspace_id,created_by) REFERENCES memberships(workspace_id,account_id),
    CHECK(parent_id IS NULL OR parent_id < manual_id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Immutable manual source links and assignment receipts';
