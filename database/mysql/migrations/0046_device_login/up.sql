CREATE TABLE IF NOT EXISTS device_login_requests (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'One-time device registration request',
    public_id CHAR(36) NOT NULL UNIQUE COMMENT 'Approval request ID',
    user_hash BINARY(32) NOT NULL UNIQUE COMMENT 'Human confirmation code digest',
    device_hash BINARY(32) NOT NULL UNIQUE COMMENT 'Device polling secret digest',
    name VARCHAR(160) NOT NULL COMMENT 'Untrusted device display name',
    capabilities JSON NOT NULL COMMENT 'Reported platform',
    expires_at DATETIME(6) NOT NULL COMMENT 'Approval and redemption deadline',
    runtime_id BIGINT UNIQUE COMMENT 'Approved device',
    membership_revision BIGINT COMMENT 'Approver membership generation',
    consumed_at DATETIME(6) COMMENT 'Device credential issued once',
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Unauthenticated device',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Request UTC',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Approving employee',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Update UTC',
    INDEX ix_login_expiry(expires_at),
    FOREIGN KEY(runtime_id) REFERENCES runtimes(id) ON DELETE CASCADE
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Short-lived browser device approvals';
