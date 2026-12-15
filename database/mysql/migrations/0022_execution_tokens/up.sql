CREATE TABLE IF NOT EXISTS execution_tokens (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Execution token number',
    workspace_id BIGINT NOT NULL COMMENT 'Workspace',
    service_id BIGINT NOT NULL COMMENT 'Noninteractive service principal',
    public_id VARCHAR(45) NOT NULL UNIQUE COMMENT 'Public revocation identifier',
    token_hash BINARY(32) NOT NULL UNIQUE COMMENT 'Digest of the one-time displayed credential',
    operations JSON NOT NULL COMMENT 'Allowed trigger, read or cancel operations',
    plan_ids JSON NOT NULL COMMENT 'Selected plan UUIDs',
    issuer_revision BIGINT NOT NULL COMMENT 'Authorization revision at issuance',
    expires_at DATETIME(6) NOT NULL COMMENT 'First invalid instant in UTC',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Revocation flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Issuer',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Issued in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Last administrator',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated in UTC',
    UNIQUE (workspace_id,id),
    INDEX idx_execution_tokens(workspace_id,service_id,created_at),
    CONSTRAINT fk_et_service FOREIGN KEY(workspace_id,service_id) REFERENCES service_accounts(workspace_id,id),
    CONSTRAINT fk_et_issuer FOREIGN KEY(workspace_id,created_by) REFERENCES memberships(workspace_id,account_id),
    CHECK (JSON_TYPE(operations)='ARRAY' AND JSON_LENGTH(operations) BETWEEN 1 AND 3),
    CHECK (JSON_TYPE(plan_ids)='ARRAY' AND JSON_LENGTH(plan_ids) BETWEEN 1 AND 100)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Limited authority for external execution plans';

CREATE TABLE IF NOT EXISTS execution_delegations (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Delegation number',
    workspace_id BIGINT NOT NULL COMMENT 'Workspace',
    run_id BIGINT NOT NULL COMMENT 'Run submitted by a service principal',
    token_id BIGINT NOT NULL COMMENT 'Authority to recheck before dispatch',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Revocation flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Service principal',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Triggered in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Last writer',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated in UTC',
    UNIQUE (workspace_id,run_id),
    CONSTRAINT fk_ed_token FOREIGN KEY(workspace_id,token_id) REFERENCES execution_tokens(workspace_id,id),
    CONSTRAINT fk_ed_run FOREIGN KEY(workspace_id,run_id) REFERENCES console_triggers(workspace_id,run_id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Immutable CI trigger authority';
