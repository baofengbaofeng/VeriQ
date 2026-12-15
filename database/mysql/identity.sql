CREATE TABLE IF NOT EXISTS access_links (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Internal row number',
    workspace_id BIGINT NOT NULL COMMENT 'Owning workspace',
    public_id VARCHAR(45) NOT NULL COMMENT 'Opaque external UUID',
    purpose VARCHAR(16) NOT NULL COMMENT 'Purpose bound to the redemption operation',
    email VARCHAR(255) NOT NULL COMMENT 'Canonical email of the intended account',
    role VARCHAR(16) NOT NULL COMMENT 'Role to assign or current role for recovery',
    token_hash BINARY(32) NOT NULL COMMENT 'Digest of the single-use token',
    expires_at DATETIME(6) NOT NULL COMMENT 'Hard expiry in UTC',
    consumed_at DATETIME(6) NULL COMMENT 'Redemption time in UTC',
    issuer_revision BIGINT NOT NULL COMMENT 'Workspace authorization revision of the issuing administrator',
    target_revision BIGINT NULL COMMENT 'Membership revision at recovery issuance',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement flag' CHECK (deleted IN (0, 1)),
    created_by BIGINT NOT NULL COMMENT 'Account that created this row',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Account that last updated this row',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)
        COMMENT 'Last modification in UTC',
    UNIQUE (workspace_id, id),
    UNIQUE (workspace_id, public_id),
    UNIQUE (token_hash),
    KEY (workspace_id, purpose, email),
    CHECK (purpose IN ('INVITE','RESET')),
    CHECK (role IN ('VIEWER','EDITOR','ADMIN')),
    CONSTRAINT fk_access_links_workspace FOREIGN KEY (workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_access_links_created_by FOREIGN KEY (created_by) REFERENCES accounts(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
  COMMENT='One-time employee invitations and reset grants';

CREATE TABLE IF NOT EXISTS ci_tokens (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Internal row number',
    workspace_id BIGINT NOT NULL COMMENT 'Owning workspace',
    public_id VARCHAR(45) NOT NULL COMMENT 'Opaque external UUID',
    membership_id BIGINT NOT NULL COMMENT 'Service account workspace membership',
    name VARCHAR(100) NOT NULL COMMENT 'Operator-assigned service name',
    token_hash BINARY(32) NOT NULL COMMENT 'Digest of the one-time displayed bearer token',
    scopes JSON NOT NULL COMMENT 'Permitted continuous integration operations',
    expires_at DATETIME(6) NOT NULL COMMENT 'Hard expiry in UTC',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement flag' CHECK (deleted IN (0, 1)),
    created_by BIGINT NOT NULL COMMENT 'Account that created this row',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Account that last updated this row',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)
        COMMENT 'Last modification in UTC',
    UNIQUE (workspace_id, id),
    UNIQUE (workspace_id, public_id),
    UNIQUE (token_hash),
    UNIQUE (workspace_id,membership_id),
    CONSTRAINT fk_ci_tokens_workspace FOREIGN KEY (workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_ci_tokens_membership_id FOREIGN KEY (workspace_id, membership_id)
        REFERENCES memberships(workspace_id, id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
  COMMENT='Expiring integration grants for non-interactive principals';
