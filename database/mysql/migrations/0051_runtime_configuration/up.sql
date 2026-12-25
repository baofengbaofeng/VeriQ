CREATE TABLE IF NOT EXISTS veriq_config_clock (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    singleton TINYINT NOT NULL CHECK(singleton=1) COMMENT 'singleton',
    generation BIGINT NOT NULL DEFAULT 0 CHECK(generation>=0) COMMENT 'generation',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement marker' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or installation',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time UTC',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Last actor',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Last change UTC',
    UNIQUE KEY unq_config_clock(singleton)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Commit ordered publication watermark';

CREATE TABLE IF NOT EXISTS veriq_config_groups (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    group_key VARCHAR(64) NOT NULL COMMENT 'group key',
    revision BIGINT NOT NULL DEFAULT 0 CHECK(revision>=0) COMMENT 'revision',
    source_mode VARCHAR(16) NOT NULL DEFAULT 'deployment' COMMENT 'source mode',
    risk VARCHAR(16) NOT NULL COMMENT 'risk',
    setting VARCHAR(64) NOT NULL DEFAULT '' COMMENT 'setting',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement marker' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or installation',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time UTC',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Last actor',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Last change UTC',
    UNIQUE KEY unq_config_group(group_key),
    CHECK(source_mode IN ('deployment','database')),
    CHECK(risk IN ('policy','restricted'))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Installation configuration heads';

CREATE TABLE IF NOT EXISTS veriq_config_profiles (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    public_id CHAR(36) NOT NULL COMMENT 'public id',
    group_id BIGINT NOT NULL COMMENT 'group id',
    label VARCHAR(80) NOT NULL COMMENT 'label',
    sealed MEDIUMBLOB NOT NULL COMMENT 'sealed',
    fingerprint BINARY(32) NOT NULL COMMENT 'fingerprint',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement marker' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or installation',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time UTC',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Last actor',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Last change UTC',
    UNIQUE KEY unq_config_profile(public_id),
    UNIQUE KEY unq_config_import(group_id,fingerprint),
    CONSTRAINT fk_config_profile_group FOREIGN KEY(group_id) REFERENCES veriq_config_groups(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Operator registered protected configuration';

CREATE TABLE IF NOT EXISTS veriq_config_proposals (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    public_id CHAR(36) NOT NULL COMMENT 'public id',
    group_id BIGINT NOT NULL COMMENT 'group id',
    base_revision BIGINT NOT NULL COMMENT 'base revision',
    candidate VARCHAR(64) NOT NULL COMMENT 'candidate',
    reason VARCHAR(320) NOT NULL COMMENT 'reason',
    state VARCHAR(16) NOT NULL COMMENT 'state',
    revision BIGINT NOT NULL DEFAULT 1 COMMENT 'revision',
    approval_required TINYINT NOT NULL COMMENT 'approval required',
    reviewer BIGINT NOT NULL DEFAULT 0 COMMENT 'reviewer',
    expires_at DATETIME(6) NOT NULL COMMENT 'expires at',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement marker' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or installation',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time UTC',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Last actor',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Last change UTC',
    UNIQUE KEY unq_config_proposal(public_id),
    UNIQUE KEY unq_config_candidate(group_id,id),
    KEY idx_config_review(state,created_at),
    CONSTRAINT fk_config_proposal_group FOREIGN KEY(group_id) REFERENCES veriq_config_groups(id),
    CONSTRAINT fk_config_author FOREIGN KEY(created_by) REFERENCES veriq_accounts(id),
    CHECK(state IN ('draft','pending','approved','published','rejected','cancelled'))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Version bound review workflow';

CREATE TABLE IF NOT EXISTS veriq_config_revisions (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    public_id CHAR(36) NOT NULL COMMENT 'public id',
    group_id BIGINT NOT NULL COMMENT 'group id',
    revision BIGINT NOT NULL COMMENT 'revision',
    setting VARCHAR(64) NOT NULL COMMENT 'setting',
    schema_version INT NOT NULL DEFAULT 1 COMMENT 'schema version',
    digest BINARY(32) NOT NULL COMMENT 'digest',
    reason VARCHAR(320) NOT NULL COMMENT 'reason',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement marker' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or installation',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time UTC',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Last actor',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Last change UTC',
    UNIQUE KEY unq_config_revision(group_id,revision),
    UNIQUE KEY unq_config_version(public_id),
    CONSTRAINT fk_config_revision_group FOREIGN KEY(group_id) REFERENCES veriq_config_groups(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Immutable settings history';

CREATE TABLE IF NOT EXISTS veriq_config_changes (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    generation BIGINT NOT NULL COMMENT 'generation',
    group_id BIGINT NOT NULL COMMENT 'group id',
    revision BIGINT NOT NULL COMMENT 'revision',
    operation VARCHAR(20) NOT NULL COMMENT 'operation',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement marker' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or installation',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time UTC',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Last actor',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Last change UTC',
    UNIQUE KEY unq_config_change(generation),
    UNIQUE KEY unq_config_applied(group_id,revision),
    CONSTRAINT fk_config_change FOREIGN KEY(group_id,revision) REFERENCES veriq_config_revisions(group_id,revision)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Committed publication order';

CREATE TABLE IF NOT EXISTS veriq_config_receipts (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    request_key CHAR(36) NOT NULL COMMENT 'request key',
    fingerprint BINARY(32) NOT NULL COMMENT 'fingerprint',
    result JSON NOT NULL COMMENT 'result',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement marker' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or installation',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time UTC',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Last actor',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Last change UTC',
    UNIQUE KEY unq_config_receipt(created_by,request_key),
    CONSTRAINT fk_config_actor FOREIGN KEY(created_by) REFERENCES veriq_accounts(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Idempotent configuration operations';

CREATE TABLE IF NOT EXISTS veriq_config_consumers (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    public_id CHAR(36) NOT NULL COMMENT 'public id',
    role_name VARCHAR(20) NOT NULL COMMENT 'role name',
    instance_name VARCHAR(128) NOT NULL COMMENT 'instance name',
    checked_generation BIGINT NOT NULL COMMENT 'checked generation',
    applied_generation BIGINT NOT NULL COMMENT 'applied generation',
    schema_version INT NOT NULL COMMENT 'schema version',
    error_code VARCHAR(48) NOT NULL COMMENT 'error code',
    heartbeat DATETIME(6) NOT NULL COMMENT 'heartbeat',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement marker' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating principal or installation',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time UTC',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Last actor',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Last change UTC',
    UNIQUE KEY unq_config_process(public_id),
    KEY idx_config_heartbeat(heartbeat)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Observed process generation and last good snapshot';

INSERT INTO veriq_config_clock(singleton) VALUES(1) ON DUPLICATE KEY UPDATE singleton=1;
INSERT INTO veriq_config_groups(group_key,risk) VALUES
    ('METADATA_RETENTION_DAYS','policy'),
    ('AUTO_ARCHIVE_DAYS','policy'),
    ('AI_TARGETS','restricted'),
    ('AI_PROVIDERS','restricted'),
    ('EVIDENCE_TARGETS','restricted'),
    ('EVIDENCE_DATABASE_TARGETS','restricted'),
    ('EVIDENCE_SOURCES','restricted'),
    ('HTTP_DATASETS','restricted'),
    ('ASSET_SOURCES','restricted'),
    ('DELIVERY_TARGETS','restricted'),
    ('INVITATION_SMTP','restricted'),
    ('RECOVERY_SMTP','restricted'),
    ('EMPLOYEE_OAUTH','restricted')
ON DUPLICATE KEY UPDATE group_key=veriq_config_groups.group_key;
