CREATE TABLE IF NOT EXISTS repository_snapshots (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Internal identity',
    source_id BIGINT NOT NULL COMMENT 'source id',
    storage_key CHAR(36) NOT NULL COMMENT 'storage key',
    node_name VARCHAR(160) NOT NULL COMMENT 'node name',
    size_bytes BIGINT NOT NULL COMMENT 'size bytes',
    cleaned_at DATETIME(6) NULL COMMENT 'cleaned at',
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creator or system',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation UTC',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Latest operator',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Revision UTC',
    UNIQUE KEY uq_snapshot(source_id),
    UNIQUE KEY uq_storage(storage_key),
    FOREIGN KEY (source_id) REFERENCES attempt_sources(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Pinned shallow checkout per source';

CREATE TABLE IF NOT EXISTS run_archives (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Internal identity',
    workspace_id BIGINT NOT NULL COMMENT 'workspace id',
    run_id BIGINT NOT NULL COMMENT 'run id',
    state VARCHAR(12) NOT NULL COMMENT 'state',
    lease_until DATETIME(6) NULL COMMENT 'lease until',
    finished_at DATETIME(6) NULL COMMENT 'finished at',
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creator or system',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation UTC',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Latest operator',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Revision UTC',
    UNIQUE KEY uq_archive(workspace_id,run_id),
    FOREIGN KEY (run_id) REFERENCES runs(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Fence cleanup before deleting snapshots';

CREATE TABLE IF NOT EXISTS run_documents (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Internal identity',
    workspace_id BIGINT NOT NULL COMMENT 'workspace id',
    run_id BIGINT NOT NULL COMMENT 'run id',
    revision BIGINT NOT NULL COMMENT 'revision',
    document JSON NOT NULL COMMENT 'document',
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creator or system',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation UTC',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Latest operator',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Revision UTC',
    UNIQUE KEY uq_document(workspace_id,run_id,revision),
    FOREIGN KEY (run_id) REFERENCES runs(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Immutable report revisions';

CREATE TABLE IF NOT EXISTS runtime_browsers (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Internal identity',
    runtime_id BIGINT NOT NULL COMMENT 'runtime id',
    headless TINYINT NULL COMMENT 'headless',
    headed_available TINYINT NOT NULL DEFAULT 0 COMMENT 'headed available',
    health VARCHAR(32) NOT NULL COMMENT 'health',
    revision BIGINT NOT NULL DEFAULT 0 COMMENT 'revision',
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creator or system',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation UTC',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Latest operator',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Revision UTC',
    UNIQUE KEY uq_device_browser(runtime_id),
    FOREIGN KEY (runtime_id) REFERENCES runtimes(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Mode requested by authorized manager and observed by agent';

CREATE TABLE IF NOT EXISTS attempt_browsers (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Internal identity',
    attempt_id BIGINT NOT NULL COMMENT 'attempt id',
    headless TINYINT NOT NULL COMMENT 'headless',
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creator or system',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation UTC',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Latest operator',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Revision UTC',
    UNIQUE KEY uq_attempt_browser(attempt_id),
    FOREIGN KEY (attempt_id) REFERENCES attempts(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Claim time execution mode';

CREATE TABLE IF NOT EXISTS agent_profiles (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Internal identity',
    workspace_id BIGINT NOT NULL COMMENT 'workspace id',
    revision BIGINT NOT NULL COMMENT 'revision',
    settings JSON NOT NULL COMMENT 'settings',
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creator or system',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation UTC',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Latest operator',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Revision UTC',
    UNIQUE KEY uq_agent_profile(workspace_id),
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Workspace assistant preferences';

CREATE TABLE IF NOT EXISTS conversation_profiles (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Internal identity',
    conversation_id BIGINT NOT NULL COMMENT 'conversation id',
    settings JSON NOT NULL COMMENT 'settings',
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creator or system',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation UTC',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Latest operator',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Revision UTC',
    UNIQUE KEY uq_conv_profile(conversation_id),
    FOREIGN KEY (conversation_id) REFERENCES conversations(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Pinned prompt at conversation creation';

CREATE TABLE IF NOT EXISTS skills (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Internal identity',
    public_id CHAR(36) NOT NULL COMMENT 'public id',
    code VARCHAR(64) NOT NULL COMMENT 'code',
    enabled TINYINT NOT NULL DEFAULT 1 COMMENT 'enabled',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'deleted',
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creator or system',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation UTC',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Latest operator',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Revision UTC',
    UNIQUE KEY uq_skill(public_id),
    UNIQUE KEY uq_skill_owner(created_by,code)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Personal skill identity';

CREATE TABLE IF NOT EXISTS skill_versions (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Internal identity',
    skill_id BIGINT NOT NULL COMMENT 'skill id',
    public_id CHAR(36) NOT NULL COMMENT 'public id',
    revision BIGINT NOT NULL COMMENT 'revision',
    name VARCHAR(160) NOT NULL COMMENT 'name',
    description VARCHAR(1000) NOT NULL COMMENT 'description',
    manifest JSON NOT NULL COMMENT 'manifest',
    storage_kind VARCHAR(8) NOT NULL COMMENT 'storage kind',
    content MEDIUMBLOB NULL COMMENT 'content',
    content_hash BINARY(32) NOT NULL COMMENT 'content hash',
    scripted TINYINT NOT NULL COMMENT 'scripted',
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creator or system',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation UTC',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Latest operator',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Revision UTC',
    UNIQUE KEY uq_version(public_id),
    UNIQUE KEY uq_skill_ver(skill_id,revision),
    FOREIGN KEY (skill_id) REFERENCES skills(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Immutable upload and metadata';

CREATE TABLE IF NOT EXISTS workspace_skills (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Internal identity',
    workspace_id BIGINT NOT NULL COMMENT 'workspace id',
    version_id BIGINT NOT NULL COMMENT 'version id',
    shared TINYINT NOT NULL DEFAULT 0 COMMENT 'shared',
    approved TINYINT NOT NULL DEFAULT 0 COMMENT 'approved',
    enabled TINYINT NOT NULL DEFAULT 1 COMMENT 'enabled',
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creator or system',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation UTC',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Latest operator',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Revision UTC',
    UNIQUE KEY uq_skill_grant(workspace_id,version_id),
    FOREIGN KEY (version_id) REFERENCES skill_versions(id),
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Sharing and approvals for immutable versions';

CREATE TABLE IF NOT EXISTS skill_executions (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Internal identity',
    workspace_id BIGINT NOT NULL COMMENT 'workspace id',
    version_id BIGINT NOT NULL COMMENT 'version id',
    conversation_id BIGINT NULL COMMENT 'conversation id',
    state VARCHAR(16) NOT NULL COMMENT 'state',
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creator or system',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation UTC',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Latest operator',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Revision UTC',
    FOREIGN KEY (version_id) REFERENCES skill_versions(id),
    FOREIGN KEY (workspace_id) REFERENCES workspaces(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Skill use and execution receipts';
