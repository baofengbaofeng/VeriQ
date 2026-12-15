CREATE TABLE IF NOT EXISTS workspace_changes (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal receipt identity',
    workspace_id BIGINT NOT NULL COMMENT 'Workspace changed by this operation',
    revision BIGINT NOT NULL COMMENT 'Workspace revision after commit' CHECK(revision >= 1),
    request_key VARCHAR(45) NOT NULL COMMENT 'Client operation UUID',
    request_hash BINARY(32) NOT NULL COMMENT 'SHA-256 of operation, target, base revision and normalized name',
    name VARCHAR(200) NOT NULL COMMENT 'Workspace name at this revision',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Original authorizing employee',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Updating employee',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated at',
    UNIQUE(workspace_id,id),
    UNIQUE(workspace_id,revision),
    UNIQUE(created_by,request_key),
    CONSTRAINT fk_workspace_changes_workspace FOREIGN KEY(workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_workspace_changes_actor FOREIGN KEY(created_by) REFERENCES accounts(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Workspace creation and rename receipts';
