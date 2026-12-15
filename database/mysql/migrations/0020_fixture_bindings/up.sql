CREATE TABLE IF NOT EXISTS fixture_bindings (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal fixture binding',
    workspace_id BIGINT NOT NULL COMMENT 'Owning workspace',
    job_id BIGINT NOT NULL COMMENT 'Logical job bound to a protected business identity',
    adapter_version BIGINT NOT NULL COMMENT 'Approved fixture authentication configuration',
    credential_version BIGINT NOT NULL COMMENT 'Independent encrypted fixture secret version',
    identity_hash BINARY(32) NOT NULL COMMENT 'Digest of the allowed fixture identity',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Run initiator',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Updating principal',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Last update in UTC',
    UNIQUE(workspace_id,job_id),
    CONSTRAINT fk_fixture_job FOREIGN KEY(workspace_id,job_id) REFERENCES execution_bindings(workspace_id,job_id),
    CONSTRAINT fk_fixture_adapter FOREIGN KEY(workspace_id,adapter_version) REFERENCES asset_versions(workspace_id,id),
    CONSTRAINT fk_fixture_credential FOREIGN KEY(workspace_id,credential_version) REFERENCES asset_versions(workspace_id,id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Separate credential scope for prepare and cleanup';
