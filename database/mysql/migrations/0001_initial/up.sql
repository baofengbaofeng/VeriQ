CREATE TABLE IF NOT EXISTS schema_versions (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    version BIGINT UNIQUE NOT NULL COMMENT 'Version',
    digest BINARY(32) NOT NULL COMMENT 'Digest',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or system zero',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created at',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Updating principal or system zero',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated at'
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Schema versions';

CREATE TABLE IF NOT EXISTS accounts (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    public_id VARCHAR(45) NOT NULL UNIQUE COMMENT 'Public id',
    email VARCHAR(255) UNIQUE NOT NULL COMMENT 'Email',
    password_hash VARCHAR(255) NOT NULL COMMENT 'Password hash',
    preferences JSON DEFAULT NULL COMMENT 'Language, timezone, theme and table ordering',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or system zero',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created at',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Updating principal or system zero',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated at'
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Accounts';

CREATE TABLE IF NOT EXISTS workspaces (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    public_id VARCHAR(45) NOT NULL UNIQUE COMMENT 'Public id',
    name VARCHAR(200) NOT NULL COMMENT 'Name',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or system zero',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created at',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Updating principal or system zero',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated at'
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Workspaces';

CREATE TABLE IF NOT EXISTS memberships (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    workspace_id BIGINT NOT NULL COMMENT 'Workspace id',
    account_id BIGINT NOT NULL COMMENT 'Account id',
    role VARCHAR(16) NOT NULL COMMENT 'Role',
    revision BIGINT DEFAULT 1 NOT NULL COMMENT 'Revision',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or system zero',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created at',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Updating principal or system zero',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated at',
    UNIQUE(workspace_id,id),
    CONSTRAINT fk_memberships_workspace FOREIGN KEY(workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_memberships_account_id FOREIGN KEY(account_id) REFERENCES accounts(id),
    UNIQUE(workspace_id,account_id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Memberships';

CREATE TABLE IF NOT EXISTS sessions (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    account_id BIGINT NOT NULL COMMENT 'Account id',
    token_hash BINARY(32) UNIQUE NOT NULL COMMENT 'Token hash',
    csrf_hash BINARY(32) NULL COMMENT 'Csrf hash',
    expires_at DATETIME(6) NOT NULL COMMENT 'Expires at',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or system zero',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created at',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Updating principal or system zero',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated at',
    CONSTRAINT fk_sessions_account_id FOREIGN KEY(account_id) REFERENCES accounts(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Sessions';

CREATE TABLE IF NOT EXISTS runtimes (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    workspace_id BIGINT NOT NULL COMMENT 'Workspace id',
    public_id VARCHAR(45) NOT NULL UNIQUE COMMENT 'Public id',
    name VARCHAR(200) NOT NULL COMMENT 'Name',
    token_hash BINARY(32) UNIQUE NOT NULL COMMENT 'Token hash',
    epoch BIGINT DEFAULT 1 NOT NULL COMMENT 'Epoch',
    revision BIGINT DEFAULT 1 NOT NULL COMMENT 'Revision',
    quota INT DEFAULT 1 NOT NULL COMMENT 'Quota',
    owner_hash BINARY(32) NULL COMMENT 'Exclusive active agent instance digest',
    last_seen DATETIME(6) NULL COMMENT 'Last seen',
    engine VARCHAR(100) NOT NULL COMMENT 'Engine',
    enrolled TINYINT DEFAULT 0 NOT NULL COMMENT 'Enrolled',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or system zero',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created at',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Updating principal or system zero',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated at',
    UNIQUE(workspace_id,id),
    CONSTRAINT fk_runtimes_workspace FOREIGN KEY(workspace_id) REFERENCES workspaces(id),
    CHECK(quota BETWEEN 1 AND 8)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Runtimes';

CREATE TABLE IF NOT EXISTS compilations (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    workspace_id BIGINT NOT NULL COMMENT 'Workspace id',
    public_id VARCHAR(45) NOT NULL UNIQUE COMMENT 'Public id',
    title VARCHAR(200) NOT NULL COMMENT 'Title',
    source MEDIUMTEXT NOT NULL COMMENT 'Source',
    dependencies JSON NOT NULL COMMENT 'Dependencies',
    resource_key VARCHAR(200) NULL COMMENT 'Resource key',
    timeout_ms INT NOT NULL COMMENT 'Timeout ms',
    state VARCHAR(16) NOT NULL COMMENT 'State',
    fence BIGINT DEFAULT 0 NOT NULL COMMENT 'Fence',
    deadline DATETIME(6) NULL COMMENT 'Deadline',
    diagnostics TEXT NULL COMMENT 'Diagnostics',
    engine VARCHAR(100) NOT NULL COMMENT 'Engine',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or system zero',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created at',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Updating principal or system zero',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated at',
    UNIQUE(workspace_id,id),
    CONSTRAINT fk_compilations_workspace FOREIGN KEY(workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_compilations_created_by FOREIGN KEY(created_by) REFERENCES accounts(id),
    INDEX(state,deadline,id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Compilations';

CREATE TABLE IF NOT EXISTS publications (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    workspace_id BIGINT NOT NULL COMMENT 'Workspace id',
    public_id VARCHAR(45) NOT NULL UNIQUE COMMENT 'Public id',
    compilation_id BIGINT UNIQUE NOT NULL COMMENT 'Compilation id',
    revision BIGINT NOT NULL COMMENT 'Revision',
    title VARCHAR(200) NOT NULL COMMENT 'Title',
    script MEDIUMTEXT NOT NULL COMMENT 'Script',
    digest BINARY(32) NOT NULL COMMENT 'Digest',
    inventory JSON NOT NULL COMMENT 'Inventory',
    frozen JSON NOT NULL COMMENT 'Frozen',
    resource_key VARCHAR(200) NULL COMMENT 'Resource key',
    timeout_ms INT NOT NULL COMMENT 'Timeout ms',
    engine VARCHAR(100) NOT NULL COMMENT 'Engine',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or system zero',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created at',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Updating principal or system zero',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated at',
    UNIQUE(workspace_id,id),
    CONSTRAINT fk_publications_workspace FOREIGN KEY(workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_publications_compilation_id FOREIGN KEY(workspace_id,compilation_id) REFERENCES compilations(workspace_id,id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Publications';

CREATE TABLE IF NOT EXISTS runs (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    workspace_id BIGINT NOT NULL COMMENT 'Workspace id',
    public_id VARCHAR(45) NOT NULL UNIQUE COMMENT 'Public id',
    request_key VARCHAR(100) NOT NULL COMMENT 'Request key',
    digest BINARY(32) NOT NULL COMMENT 'Digest',
    publication_id BIGINT NOT NULL COMMENT 'Publication id',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or system zero',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created at',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Updating principal or system zero',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated at',
    UNIQUE(workspace_id,id),
    CONSTRAINT fk_runs_workspace FOREIGN KEY(workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_runs_publication_id FOREIGN KEY(workspace_id,publication_id) REFERENCES publications(workspace_id,id),
    UNIQUE(workspace_id,created_by,request_key)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Runs';

CREATE TABLE IF NOT EXISTS jobs (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    workspace_id BIGINT NOT NULL COMMENT 'Workspace id',
    public_id VARCHAR(45) NOT NULL UNIQUE COMMENT 'Public id',
    run_id BIGINT NOT NULL COMMENT 'Run id',
    publication_id BIGINT NOT NULL COMMENT 'Publication id',
    matrix_index INT NOT NULL COMMENT 'Matrix index',
    payload JSON NOT NULL COMMENT 'Payload',
    state VARCHAR(16) NOT NULL COMMENT 'State',
    fence BIGINT DEFAULT 0 NOT NULL COMMENT 'Fence',
    debug TINYINT DEFAULT 0 NOT NULL COMMENT 'Debug',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or system zero',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created at',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Updating principal or system zero',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated at',
    UNIQUE(workspace_id,id),
    CONSTRAINT fk_jobs_workspace FOREIGN KEY(workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_jobs_publication_id FOREIGN KEY(workspace_id,publication_id) REFERENCES publications(workspace_id,id),
    CONSTRAINT fk_jobs_run_id FOREIGN KEY(workspace_id,run_id) REFERENCES runs(workspace_id,id),
    UNIQUE(run_id,matrix_index),
    INDEX(workspace_id,state,id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Jobs';

CREATE TABLE IF NOT EXISTS attempts (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    workspace_id BIGINT NOT NULL COMMENT 'Workspace id',
    public_id VARCHAR(45) NOT NULL UNIQUE COMMENT 'Public id',
    runtime_id BIGINT NOT NULL COMMENT 'Runtime id',
    job_id BIGINT NOT NULL COMMENT 'Job id',
    epoch BIGINT NOT NULL COMMENT 'Epoch',
    fence BIGINT NOT NULL COMMENT 'Fence',
    lease_hash BINARY(32) NOT NULL COMMENT 'Lease hash',
    nonce VARCHAR(45) NOT NULL COMMENT 'Nonce',
    expires_at DATETIME(6) NOT NULL COMMENT 'Expires at',
    phase VARCHAR(16) NOT NULL COMMENT 'Phase',
    capacity VARCHAR(16) NOT NULL COMMENT 'Capacity',
    evidence VARCHAR(16) NOT NULL COMMENT 'Evidence',
    outcome VARCHAR(16) NULL COMMENT 'Outcome',
    cancel TINYINT DEFAULT 0 NOT NULL COMMENT 'Cancel',
    sequence_no BIGINT DEFAULT 0 NOT NULL COMMENT 'Sequence no',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or system zero',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created at',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Updating principal or system zero',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated at',
    UNIQUE(workspace_id,id),
    CONSTRAINT fk_attempts_workspace FOREIGN KEY(workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_attempts_runtime_id FOREIGN KEY(workspace_id,runtime_id) REFERENCES runtimes(workspace_id,id),
    CONSTRAINT fk_attempts_job_id FOREIGN KEY(workspace_id,job_id) REFERENCES jobs(workspace_id,id),
    UNIQUE(job_id,fence),
    INDEX(capacity,expires_at),
    INDEX(runtime_id,capacity)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Attempts';

CREATE TABLE IF NOT EXISTS claim_receipts (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    workspace_id BIGINT NOT NULL COMMENT 'Workspace id',
    runtime_id BIGINT NOT NULL COMMENT 'Runtime id',
    request_key VARCHAR(45) NOT NULL COMMENT 'Request key',
    digest BINARY(32) NOT NULL COMMENT 'Digest',
    attempt_id BIGINT NULL COMMENT 'Attempt id',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or system zero',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created at',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Updating principal or system zero',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated at',
    UNIQUE(workspace_id,id),
    CONSTRAINT fk_claim_receipts_workspace FOREIGN KEY(workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_claim_receipts_runtime_id FOREIGN KEY(workspace_id,runtime_id) REFERENCES runtimes(workspace_id,id),
    CONSTRAINT fk_claim_receipts_attempt_id FOREIGN KEY(workspace_id,attempt_id) REFERENCES attempts(workspace_id,id),
    UNIQUE(runtime_id,request_key)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Claim receipts';

CREATE TABLE IF NOT EXISTS capacity_pools (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    pool_key VARCHAR(255) UNIQUE NOT NULL COMMENT 'Pool key',
    ceiling INT NOT NULL COMMENT 'Ceiling',
    occupied INT DEFAULT 0 NOT NULL COMMENT 'Occupied',
    frozen TINYINT DEFAULT 0 NOT NULL COMMENT 'Frozen',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or system zero',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created at',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Updating principal or system zero',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated at',
    CHECK(occupied>=0 AND ceiling>=1)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Capacity pools';

CREATE TABLE IF NOT EXISTS capacity_reservations (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    workspace_id BIGINT NOT NULL COMMENT 'Workspace id',
    attempt_id BIGINT NOT NULL COMMENT 'Attempt id',
    pool_id BIGINT NOT NULL COMMENT 'Pool id',
    state VARCHAR(16) NOT NULL COMMENT 'State',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or system zero',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created at',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Updating principal or system zero',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated at',
    UNIQUE(workspace_id,id),
    CONSTRAINT fk_capacity_reservations_workspace FOREIGN KEY(workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_capacity_reservations_attempt_id FOREIGN KEY(workspace_id,attempt_id) REFERENCES attempts(workspace_id,id),
    UNIQUE(attempt_id,pool_id),
    CONSTRAINT fk_capacity_pool FOREIGN KEY(pool_id) REFERENCES capacity_pools(id),
    INDEX(pool_id,state)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Capacity reservations';

CREATE TABLE IF NOT EXISTS execution_events (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    workspace_id BIGINT NOT NULL COMMENT 'Workspace id',
    attempt_id BIGINT NOT NULL COMMENT 'Attempt id',
    sequence_no BIGINT NOT NULL COMMENT 'Sequence no',
    payload JSON NOT NULL COMMENT 'Payload',
    digest BINARY(32) NOT NULL COMMENT 'Digest',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or system zero',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created at',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Updating principal or system zero',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated at',
    UNIQUE(workspace_id,id),
    CONSTRAINT fk_execution_events_workspace FOREIGN KEY(workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_execution_events_attempt_id FOREIGN KEY(workspace_id,attempt_id) REFERENCES attempts(workspace_id,id),
    UNIQUE(attempt_id,sequence_no)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Execution events';

CREATE TABLE IF NOT EXISTS stop_receipts (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    workspace_id BIGINT NOT NULL COMMENT 'Workspace id',
    public_id VARCHAR(45) NOT NULL UNIQUE COMMENT 'Public id',
    attempt_id BIGINT UNIQUE NOT NULL COMMENT 'Attempt id',
    proof JSON NOT NULL COMMENT 'Proof',
    digest BINARY(32) NOT NULL COMMENT 'Digest',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or system zero',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created at',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Updating principal or system zero',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated at',
    UNIQUE(workspace_id,id),
    CONSTRAINT fk_stop_receipts_workspace FOREIGN KEY(workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_stop_receipts_attempt_id FOREIGN KEY(workspace_id,attempt_id) REFERENCES attempts(workspace_id,id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Stop receipts';

CREATE TABLE IF NOT EXISTS completion_receipts (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    workspace_id BIGINT NOT NULL COMMENT 'Workspace id',
    public_id VARCHAR(45) NOT NULL UNIQUE COMMENT 'Public id',
    attempt_id BIGINT UNIQUE NOT NULL COMMENT 'Attempt id',
    manifest JSON NOT NULL COMMENT 'Manifest',
    digest BINARY(32) NOT NULL COMMENT 'Digest',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or system zero',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created at',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Updating principal or system zero',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated at',
    UNIQUE(workspace_id,id),
    CONSTRAINT fk_completion_receipts_workspace FOREIGN KEY(workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_completion_receipts_attempt_id FOREIGN KEY(workspace_id,attempt_id) REFERENCES attempts(workspace_id,id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Completion receipts';

CREATE TABLE IF NOT EXISTS artifacts (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    workspace_id BIGINT NOT NULL COMMENT 'Workspace id',
    public_id VARCHAR(45) NOT NULL UNIQUE COMMENT 'Public id',
    attempt_id BIGINT NOT NULL COMMENT 'Attempt id',
    digest BINARY(32) NOT NULL COMMENT 'Digest',
    size_bytes BIGINT NOT NULL COMMENT 'Size bytes',
    object_key VARCHAR(255) NOT NULL COMMENT 'Object key',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or system zero',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created at',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Updating principal or system zero',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated at',
    UNIQUE(workspace_id,id),
    CONSTRAINT fk_artifacts_workspace FOREIGN KEY(workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_artifacts_attempt_id FOREIGN KEY(workspace_id,attempt_id) REFERENCES attempts(workspace_id,id),
    UNIQUE(attempt_id,digest)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Artifacts';

CREATE TABLE IF NOT EXISTS audit_events (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    workspace_id BIGINT NOT NULL COMMENT 'Workspace id',
    public_id VARCHAR(45) NOT NULL UNIQUE COMMENT 'Public id',
    actor VARCHAR(100) NOT NULL COMMENT 'Actor',
    operation VARCHAR(100) NOT NULL COMMENT 'Operation',
    request_key VARCHAR(100) NOT NULL COMMENT 'Request key',
    target VARCHAR(100) NOT NULL COMMENT 'Target',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or system zero',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created at',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Updating principal or system zero',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated at',
    UNIQUE(workspace_id,id),
    CONSTRAINT fk_audit_events_workspace FOREIGN KEY(workspace_id) REFERENCES workspaces(id),
    INDEX(workspace_id,id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Audit events';

CREATE TABLE IF NOT EXISTS outbox (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    workspace_id BIGINT NOT NULL COMMENT 'Workspace id',
    event_id BIGINT NOT NULL COMMENT 'Event id',
    topic VARCHAR(100) NOT NULL COMMENT 'Topic',
    state VARCHAR(16) NOT NULL COMMENT 'State',
    next_at DATETIME(6) NOT NULL COMMENT 'Next at',
    retries INT DEFAULT 0 NOT NULL COMMENT 'Retries',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or system zero',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created at',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Updating principal or system zero',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated at',
    UNIQUE(workspace_id,id),
    CONSTRAINT fk_outbox_workspace FOREIGN KEY(workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_outbox_event_id FOREIGN KEY(workspace_id,event_id) REFERENCES audit_events(workspace_id,id),
    UNIQUE(event_id,topic),
    INDEX(state,next_at)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Outbox';

CREATE TABLE IF NOT EXISTS offline_reports (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    workspace_id BIGINT NOT NULL COMMENT 'Workspace id',
    public_id VARCHAR(45) NOT NULL UNIQUE COMMENT 'Public id',
    runtime_id BIGINT NOT NULL COMMENT 'Runtime id',
    package_key VARCHAR(45) NOT NULL COMMENT 'Package key',
    attempt_key VARCHAR(45) NOT NULL COMMENT 'Attempt key',
    manifest JSON NOT NULL COMMENT 'Manifest',
    proof JSON NOT NULL COMMENT 'Proof',
    outcome VARCHAR(16) NOT NULL COMMENT 'Outcome',
    digest BINARY(32) NOT NULL COMMENT 'Digest',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or system zero',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created at',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Updating principal or system zero',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated at',
    UNIQUE(workspace_id,id),
    CONSTRAINT fk_offline_reports_workspace FOREIGN KEY(workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_offline_reports_runtime_id FOREIGN KEY(workspace_id,runtime_id) REFERENCES runtimes(workspace_id,id),
    UNIQUE(runtime_id,attempt_key)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Offline reports';

CREATE TABLE IF NOT EXISTS desktop_grants (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    account_id BIGINT NOT NULL COMMENT 'Account id',
    challenge VARCHAR(45) NOT NULL COMMENT 'Challenge',
    code_hash BINARY(32) UNIQUE NOT NULL COMMENT 'Code hash',
    expires_at DATETIME(6) NOT NULL COMMENT 'Expires at',
    session_id BIGINT NOT NULL COMMENT 'Session id',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or system zero',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created at',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Updating principal or system zero',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated at',
    CONSTRAINT fk_desktop_grants_account_id FOREIGN KEY(account_id) REFERENCES accounts(id),
    CONSTRAINT fk_grant_session FOREIGN KEY(session_id) REFERENCES sessions(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Desktop grants';

CREATE TABLE IF NOT EXISTS inbox (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    workspace_id BIGINT NOT NULL COMMENT 'Workspace id',
    public_id VARCHAR(45) NOT NULL UNIQUE COMMENT 'Public id',
    event_id BIGINT NOT NULL COMMENT 'Event id',
    account_id BIGINT NOT NULL COMMENT 'Account id',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or system zero',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created at',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Updating principal or system zero',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated at',
    UNIQUE(workspace_id,id),
    CONSTRAINT fk_inbox_workspace FOREIGN KEY(workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_inbox_event_id FOREIGN KEY(workspace_id,event_id) REFERENCES audit_events(workspace_id,id),
    CONSTRAINT fk_inbox_account_id FOREIGN KEY(account_id) REFERENCES accounts(id),
    UNIQUE(event_id,account_id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Inbox';

