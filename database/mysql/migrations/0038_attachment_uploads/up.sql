CREATE TABLE IF NOT EXISTS attachment_uploads (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Private staging identity',
    workspace_id BIGINT NOT NULL DEFAULT 0 COMMENT 'Authorized workspace',
    public_id VARCHAR(36) NOT NULL DEFAULT '' COMMENT 'Client upload UUID, scoped to owner and workspace',
    purpose VARCHAR(16) NOT NULL DEFAULT '' COMMENT 'Permitted submission flow'
        CHECK (purpose IN ('DEFECT','ASSISTANT','REQUIREMENT')),
    size_bytes INT NOT NULL DEFAULT 0 COMMENT 'Declared original length' CHECK (size_bytes BETWEEN 1 AND 10485760),
    received_bytes INT NOT NULL DEFAULT 0 COMMENT 'Contiguous immutable prefix',
    expires_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Fixed expiry in UTC',
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Private owner',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Started in UTC',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Last writer',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)
        COMMENT 'Updated in UTC',
    CONSTRAINT ck_attachment_prefix CHECK (received_bytes BETWEEN 0 AND size_bytes),
    UNIQUE KEY unq_attachment_owner (workspace_id,created_by,public_id),
    INDEX idx_attachment_expiry (expires_at,id),
    CONSTRAINT fk_attachment_owner FOREIGN KEY (workspace_id,created_by) REFERENCES memberships(workspace_id,account_id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Temporary attachment uploads';

CREATE TABLE IF NOT EXISTS attachment_chunks (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Encrypted chunk identity',
    upload_id BIGINT NOT NULL DEFAULT 0 COMMENT 'Parent upload',
    byte_offset INT NOT NULL DEFAULT 0 COMMENT 'Zero-based offset'
        CHECK (byte_offset BETWEEN 0 AND 9961472 AND MOD(byte_offset,524288)=0),
    sealed MEDIUMBLOB NOT NULL COMMENT 'Authenticated encrypted bytes for this offset',
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Uploader',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Received in UTC',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Last writer',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)
        COMMENT 'Updated in UTC',
    UNIQUE KEY unq_attachment_offset (upload_id,byte_offset),
    CONSTRAINT fk_chunk_upload FOREIGN KEY (upload_id) REFERENCES attachment_uploads(id) ON DELETE CASCADE
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Temporary attachment bytes';
