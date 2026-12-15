ALTER TABLE asset_versions MODIFY asset_key VARCHAR(160) NOT NULL COMMENT 'Stable resource name';
CREATE TABLE IF NOT EXISTS requirement_imports (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal receipt identity',
    workspace_id BIGINT NOT NULL COMMENT 'Importing workspace',
    request_id VARCHAR(45) NOT NULL COMMENT 'Client request UUID within the author scope',
    input_hash BINARY(32) NOT NULL COMMENT 'Digest of canonical submitted data',
    version_id BIGINT NULL COMMENT 'Result set before commit',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Submitting account',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Last updating account',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Last change in UTC',
    UNIQUE(workspace_id,created_by,request_id),
    UNIQUE(workspace_id,version_id),
    CONSTRAINT fk_requirement_import_actor FOREIGN KEY(created_by) REFERENCES accounts(id),
    CONSTRAINT fk_requirement_import_workspace FOREIGN KEY(workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_requirement_import_result FOREIGN KEY(workspace_id,version_id) REFERENCES asset_versions(workspace_id,id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Replay protection for requirement imports';

CREATE TABLE IF NOT EXISTS requirement_edits (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal correction identity',
    workspace_id BIGINT NOT NULL COMMENT 'Owning workspace',
    version_id BIGINT NOT NULL COMMENT 'Unmodified requirement source revision',
    revision BIGINT NOT NULL COMMENT 'Monotonic presentation correction number' CHECK(revision>0),
    markdown MEDIUMTEXT NOT NULL COMMENT 'Corrected text without changing the cited original',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Correcting account',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Last updating account',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Last change in UTC',
    UNIQUE(workspace_id,version_id,revision),
    CONSTRAINT fk_requirement_edit_actor FOREIGN KEY(created_by) REFERENCES accounts(id),
    CONSTRAINT fk_requirement_edit_parent FOREIGN KEY(workspace_id,version_id) REFERENCES asset_versions(workspace_id,id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Append-only requirement presentation history';
