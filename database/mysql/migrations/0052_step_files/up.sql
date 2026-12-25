CREATE TABLE IF NOT EXISTS veriq_step_files (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    workspace_id BIGINT NOT NULL DEFAULT 0 COMMENT 'Owning workspace',
    public_id VARCHAR(36) NOT NULL DEFAULT '' COMMENT 'Immutable file version UUID',
    filename VARCHAR(200) NOT NULL DEFAULT '' COMMENT 'Original basename',
    media_type VARCHAR(127) NOT NULL DEFAULT '' COMMENT 'Browser input media type',
    size_bytes INT NOT NULL DEFAULT 0 COMMENT 'Original byte count' CHECK(size_bytes BETWEEN 1 AND 10485760),
    digest BINARY(32) NOT NULL COMMENT 'Original SHA-256',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement marker' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating account',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time UTC',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Last actor',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Last change UTC',
    UNIQUE KEY unq_step_file_version(workspace_id,public_id),
    UNIQUE KEY unq_step_file_id(workspace_id,id),
    CONSTRAINT fk_step_file_author FOREIGN KEY(workspace_id,created_by) REFERENCES veriq_memberships(workspace_id,account_id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Immutable workspace test input versions';

CREATE TABLE IF NOT EXISTS veriq_step_file_chunks (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    workspace_id BIGINT NOT NULL DEFAULT 0 COMMENT 'Owning workspace',
    file_id BIGINT NOT NULL DEFAULT 0 COMMENT 'Immutable version',
    part INT NOT NULL DEFAULT 0 COMMENT 'Zero based part number' CHECK(part BETWEEN 0 AND 26),
    sealed MEDIUMBLOB NOT NULL COMMENT 'Authenticated encrypted part',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement marker' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating account',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time UTC',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Last actor',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Last change UTC',
    UNIQUE KEY unq_step_file_part(workspace_id,file_id,part),
    CONSTRAINT fk_step_file_part FOREIGN KEY(workspace_id,file_id) REFERENCES veriq_step_files(workspace_id,id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Private test input transfer parts';

ALTER TABLE veriq_attachment_uploads
    DROP CHECK veriq_attachment_uploads_chk_1,
    ADD CONSTRAINT veriq_attachment_uploads_chk_1 CHECK (purpose IN ('DEFECT','ASSISTANT','REQUIREMENT','STEP_FILE'));
