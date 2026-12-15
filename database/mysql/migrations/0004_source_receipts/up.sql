CREATE TABLE IF NOT EXISTS source_receipts (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    workspace_id BIGINT NOT NULL COMMENT 'Owning workspace',
    attachment_id BIGINT NOT NULL COMMENT 'Published defect attachment',
    request_key VARCHAR(45) NOT NULL COMMENT 'Caller operation UUID',
    request_hash BINARY(32) NOT NULL COMMENT 'SHA-256 of authorized object, revision and source selection',
    content_hash BINARY(32) NOT NULL COMMENT 'SHA-256 of the published bytes',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Authorizing account',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Updating principal',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated at',
    UNIQUE(workspace_id,created_by,request_key),
    UNIQUE(workspace_id,attachment_id),
    CONSTRAINT fk_source_receipts_attachment FOREIGN KEY(workspace_id,attachment_id) REFERENCES defect_attachments(workspace_id,id),
    CONSTRAINT fk_source_receipts_account FOREIGN KEY(created_by) REFERENCES accounts(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Idempotent evidence capture receipts';
