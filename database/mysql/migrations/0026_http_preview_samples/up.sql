CREATE TABLE IF NOT EXISTS http_preview_samples (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Masked sample context',
    workspace_id BIGINT NOT NULL COMMENT 'Authorization scope',
    public_id VARCHAR(45) NOT NULL UNIQUE COMMENT 'Opaque read and close handle',
    resource_id BIGINT NOT NULL COMMENT 'Dataset being previewed',
    input_hash BINARY(32) NOT NULL COMMENT 'Keyed digest of authorized declaration and arguments',
    samples JSON NOT NULL COMMENT 'First ten mapped rows, field names only',
    expires_at DATETIME(6) NOT NULL COMMENT 'Idle deadline in UTC',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Authorized editor',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Last editor',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated in UTC',
    INDEX preview_owner(created_by,expires_at),
    INDEX preview_expiry(expires_at),
    CONSTRAINT fk_preview_member FOREIGN KEY(workspace_id,created_by) REFERENCES memberships(workspace_id,account_id),
    CONSTRAINT fk_preview_resource FOREIGN KEY(workspace_id,resource_id) REFERENCES authoring_resources(workspace_id,id),
    CHECK(JSON_TYPE(samples)='ARRAY' AND JSON_LENGTH(samples)<=10 AND created_by=updated_by)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Private HTTP dataset previews with no response values';
