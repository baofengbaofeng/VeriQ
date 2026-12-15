CREATE TABLE IF NOT EXISTS workspace_keys (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal workspace key identity',
    workspace_id BIGINT NOT NULL UNIQUE COMMENT 'Workspace owning the stable key',
    workspace_key VARCHAR(200) NOT NULL UNIQUE COMMENT 'Case-sensitive directory identifier supplied during creation',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Creating administrator',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Last acting employee',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated at',
    CONSTRAINT fk_workspace_key_workspace FOREIGN KEY(workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_workspace_key_author FOREIGN KEY(created_by) REFERENCES accounts(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Optional custom workspace keys distinct from UUIDs';
