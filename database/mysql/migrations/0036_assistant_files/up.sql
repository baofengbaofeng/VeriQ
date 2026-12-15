CREATE TABLE IF NOT EXISTS assistant_files (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Private assistant attachment',
    workspace_id BIGINT NOT NULL COMMENT 'Workspace boundary',
    public_id VARCHAR(45) NOT NULL UNIQUE COMMENT 'File UUID',
    turn_id BIGINT NOT NULL COMMENT 'Turn to which the original was submitted',
    sealed MEDIUMBLOB NOT NULL COMMENT 'AES-GCM protected original bound to the workspace, turn, owner and file',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retired' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Private session owner',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time UTC',
    updated_by BIGINT NOT NULL COMMENT 'Last actor',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Update time UTC',
    INDEX assistant_files_owner(workspace_id,created_by,turn_id),
    CONSTRAINT fk_assistant_file_owner FOREIGN KEY(workspace_id,created_by) REFERENCES memberships(workspace_id,account_id),
    CONSTRAINT fk_assistant_file_turn FOREIGN KEY(workspace_id,turn_id) REFERENCES assistant_turns(workspace_id,id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Private originals submitted to an assistant turn';
