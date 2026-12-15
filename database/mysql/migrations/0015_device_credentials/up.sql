CREATE TABLE IF NOT EXISTS runtime_credentials (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    workspace_id BIGINT NOT NULL COMMENT 'Owning workspace',
    runtime_id BIGINT NOT NULL UNIQUE COMMENT 'Device with serialized rotation state',
    current_version BIGINT NOT NULL DEFAULT 1 COMMENT 'Active credential generation' CHECK(current_version>=1),
    rotation_revision BIGINT NOT NULL DEFAULT 0 COMMENT 'Last accepted proposal number' CHECK(rotation_revision>=0),
    issued_at DATETIME(6) NOT NULL COMMENT 'Activation time of current credential in UTC',
    pending_hash BINARY(32) NULL UNIQUE COMMENT 'SHA-256 of the candidate accepted only at presence',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Device coordinator uses system zero',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time in UTC',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Device coordinator uses system zero',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Last change in UTC',
    CONSTRAINT fk_runtime_credential_parent FOREIGN KEY(workspace_id,runtime_id) REFERENCES runtimes(workspace_id,id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Recoverable credential exchange without changing the device epoch';
