CREATE TABLE IF NOT EXISTS account_security (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal security record',
    account_id BIGINT NOT NULL UNIQUE COMMENT 'Interactive principal',
    disabled TINYINT NOT NULL DEFAULT 0 COMMENT 'Block interactive use without erasing identity' CHECK(disabled IN (0,1)),
    revoked_at DATETIME(6) NULL COMMENT 'External grants must be authenticated after this UTC instant',
    reset_hash BINARY(32) NULL UNIQUE COMMENT 'Single-use administrator or mail recovery digest',
    reset_expiry DATETIME(6) NULL COMMENT 'Deadline of the current reset grant',
    reset_issuer BIGINT NULL COMMENT 'Administrator who must still be authorized at redemption',
    mail_requested_at DATETIME(6) NULL COMMENT 'Latest accepted recovery request',
    mail_processed_at DATETIME(6) NULL COMMENT 'Last mail handoff or failure',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Creating principal',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time',
    updated_by BIGINT NOT NULL COMMENT 'Acting principal',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Last change',
    CHECK((reset_hash IS NULL)=(reset_expiry IS NULL)),
    CONSTRAINT fk_security_account FOREIGN KEY(account_id) REFERENCES accounts(id),
    CONSTRAINT fk_security_issuer FOREIGN KEY(reset_issuer) REFERENCES accounts(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Installation account suspension, session cutoff and one-time recovery';

CREATE TABLE IF NOT EXISTS administration_events (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal administration record',
    public_id CHAR(36) NOT NULL UNIQUE COMMENT 'Public audit identity',
    actor_id BIGINT NOT NULL COMMENT 'Account performing the operation',
    target_id BIGINT NOT NULL COMMENT 'Managed account',
    operation VARCHAR(48) NOT NULL COMMENT 'Server-selected action name',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Creating principal',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Event time in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Acting principal',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Last change',
    INDEX(target_id,created_at),
    CONSTRAINT fk_administration_actor FOREIGN KEY(actor_id) REFERENCES accounts(id),
    CONSTRAINT fk_administration_target FOREIGN KEY(target_id) REFERENCES accounts(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Installation actions outside any workspace';
