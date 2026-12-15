CREATE TABLE IF NOT EXISTS account_profiles (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    account_id BIGINT NOT NULL UNIQUE COMMENT 'Employee account',
    display_name VARCHAR(160) NULL COMMENT 'Optional employee display name',
    system_admin TINYINT NOT NULL DEFAULT 0 CHECK(system_admin IN (0,1)),
    deleted TINYINT NOT NULL DEFAULT 0 CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0,
    updated_by BIGINT NOT NULL DEFAULT 0,
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
    CONSTRAINT fk_profile_account FOREIGN KEY(account_id) REFERENCES accounts(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Employee display and system administration';

CREATE TABLE IF NOT EXISTS device_permissions (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    workspace_id BIGINT NOT NULL,
    runtime_id BIGINT NOT NULL UNIQUE,
    owner_id BIGINT NOT NULL,
    workspace_access TINYINT NOT NULL DEFAULT 0 CHECK(workspace_access IN (0,1)),
    member_ids JSON NOT NULL COMMENT 'Explicit public employee ids, rechecked at assignment',
    managed TINYINT NOT NULL DEFAULT 0 CHECK(managed IN (0,1)),
    credential_delivery TINYINT NOT NULL DEFAULT 0 CHECK(credential_delivery IN (0,1)),
    deleted TINYINT NOT NULL DEFAULT 0 CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0,
    updated_by BIGINT NOT NULL DEFAULT 0,
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
    CONSTRAINT fk_dp_runtime FOREIGN KEY(workspace_id,runtime_id) REFERENCES runtimes(workspace_id,id),
    CONSTRAINT fk_dp_owner FOREIGN KEY(owner_id) REFERENCES accounts(id),
    CHECK(JSON_TYPE(member_ids)='ARRAY'),
    CHECK(credential_delivery=0 OR managed=1)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Workspace scoped device use and trust';

INSERT INTO account_profiles(account_id,system_admin,created_by)
SELECT a.id,1,a.id FROM accounts a WHERE EXISTS (
    SELECT 1 FROM audit_events e WHERE e.actor=a.public_id AND e.operation='bootstrap' AND e.deleted=0
) AND NOT EXISTS (SELECT 1 FROM account_profiles ap WHERE ap.account_id=a.id);

INSERT INTO device_permissions(workspace_id,runtime_id,owner_id,workspace_access,member_ids,created_by)
SELECT r.workspace_id,r.id,r.created_by,1,JSON_ARRAY(),r.created_by
FROM runtimes r JOIN accounts a ON r.created_by=a.id
WHERE NOT EXISTS (SELECT 1 FROM device_permissions dp WHERE dp.runtime_id=r.id);
