CREATE TABLE IF NOT EXISTS asset_versions (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Internal row number',
    workspace_id BIGINT NOT NULL COMMENT 'Owning workspace',
    public_id VARCHAR(45) NOT NULL COMMENT 'Opaque external UUID',
    asset_key VARCHAR(100) NOT NULL COMMENT 'Stable resource name',
    revision BIGINT NOT NULL COMMENT 'Sequence within a resource',
    kind VARCHAR(16) NOT NULL COMMENT 'Invariant resource type',
    title VARCHAR(200) NOT NULL COMMENT 'Title at this revision',
    body JSON NOT NULL COMMENT 'Validated public resource content',
    digest BINARY(32) NOT NULL COMMENT 'SHA-256 of content and ordered dependencies',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement flag' CHECK (deleted IN (0, 1)),
    created_by BIGINT NOT NULL COMMENT 'Account that created this row',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Account that last updated this row',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)
        COMMENT 'Last modification in UTC',
    UNIQUE (workspace_id, id),
    UNIQUE (workspace_id, public_id),
    UNIQUE (workspace_id, asset_key, revision),
    KEY (workspace_id, kind, id),
    CHECK (revision > 0),
    CONSTRAINT fk_asset_versions_workspace FOREIGN KEY (workspace_id) REFERENCES workspaces(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
  COMMENT='Immutable requirement and resource revisions';

CREATE TABLE IF NOT EXISTS asset_dependencies (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Internal row number',
    workspace_id BIGINT NOT NULL COMMENT 'Owning workspace',
    version_id BIGINT NOT NULL COMMENT 'Dependent revision',
    dependency_id BIGINT NOT NULL COMMENT 'Required revision',
    position_index INT NOT NULL COMMENT 'Zero-based order in the snapshot',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement flag' CHECK (deleted IN (0, 1)),
    created_by BIGINT NOT NULL COMMENT 'Account that created this row',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Account that last updated this row',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)
        COMMENT 'Last modification in UTC',
    UNIQUE (workspace_id, id),
    UNIQUE (workspace_id, version_id, position_index),
    UNIQUE (workspace_id, version_id, dependency_id),
    CHECK (version_id <> dependency_id),
    CONSTRAINT fk_asset_dependencies_workspace FOREIGN KEY (workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_asset_dependencies_version_id FOREIGN KEY (workspace_id, version_id)
        REFERENCES asset_versions(workspace_id, id),
    CONSTRAINT fk_asset_dependencies_dependency_id FOREIGN KEY (workspace_id, dependency_id)
        REFERENCES asset_versions(workspace_id, id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
  COMMENT='Ordered direct dependencies of a resource revision';

CREATE TABLE IF NOT EXISTS publication_assets (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Internal row number',
    workspace_id BIGINT NOT NULL COMMENT 'Owning workspace',
    publication_id BIGINT NOT NULL COMMENT 'Published case',
    version_id BIGINT NOT NULL COMMENT 'Exact resource revision',
    position_index INT NOT NULL COMMENT 'Topological index in closure',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement flag' CHECK (deleted IN (0, 1)),
    created_by BIGINT NOT NULL COMMENT 'Account that created this row',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Account that last updated this row',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)
        COMMENT 'Last modification in UTC',
    UNIQUE (workspace_id, id),
    UNIQUE (workspace_id, publication_id, position_index),
    UNIQUE (workspace_id, publication_id, version_id),
    CONSTRAINT fk_publication_assets_workspace FOREIGN KEY (workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_publication_assets_publication_id FOREIGN KEY (workspace_id, publication_id)
        REFERENCES publications(workspace_id, id),
    CONSTRAINT fk_publication_assets_version_id FOREIGN KEY (workspace_id, version_id)
        REFERENCES asset_versions(workspace_id, id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
  COMMENT='Transitive closure sealed with a published case';

CREATE TABLE IF NOT EXISTS requirement_sources (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Internal row number',
    workspace_id BIGINT NOT NULL COMMENT 'Owning workspace',
    public_id VARCHAR(45) NOT NULL COMMENT 'Opaque external UUID',
    version_id BIGINT NOT NULL COMMENT 'Owning requirement revision',
    position_index INT NOT NULL COMMENT 'Zero-based source order',
    filename VARCHAR(255) NOT NULL COMMENT 'Original filename',
    content MEDIUMBLOB NOT NULL COMMENT 'Original bytes',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement flag' CHECK (deleted IN (0, 1)),
    created_by BIGINT NOT NULL COMMENT 'Account that created this row',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Account that last updated this row',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)
        COMMENT 'Last modification in UTC',
    UNIQUE (workspace_id, id),
    UNIQUE (workspace_id, public_id),
    UNIQUE (workspace_id, version_id, position_index),
    UNIQUE (workspace_id, version_id, filename),
    CONSTRAINT fk_requirement_sources_workspace FOREIGN KEY (workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_requirement_sources_version_id FOREIGN KEY (workspace_id, version_id)
        REFERENCES asset_versions(workspace_id, id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
  COMMENT='Exact original files bound to a requirement revision';

CREATE TABLE IF NOT EXISTS case_links (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Internal row number',
    workspace_id BIGINT NOT NULL COMMENT 'Owning workspace',
    public_id VARCHAR(45) NOT NULL COMMENT 'Opaque external UUID',
    version_id BIGINT NOT NULL COMMENT 'Cited requirement revision',
    publication_id BIGINT NOT NULL COMMENT 'Published case under test',
    anchor VARCHAR(512) NOT NULL COMMENT 'Source and location within the original document',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement flag' CHECK (deleted IN (0, 1)),
    created_by BIGINT NOT NULL COMMENT 'Account that created this row',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Account that last updated this row',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)
        COMMENT 'Last modification in UTC',
    UNIQUE (workspace_id, id),
    UNIQUE (workspace_id, public_id),
    UNIQUE (workspace_id, version_id, publication_id, anchor),
    CONSTRAINT fk_case_links_workspace FOREIGN KEY (workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_case_links_version_id FOREIGN KEY (workspace_id, version_id)
        REFERENCES asset_versions(workspace_id, id),
    CONSTRAINT fk_case_links_publication_id FOREIGN KEY (workspace_id, publication_id)
        REFERENCES publications(workspace_id, id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
  COMMENT='Explicit coverage at a cited location';

CREATE TABLE IF NOT EXISTS credential_secrets (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Internal row number',
    workspace_id BIGINT NOT NULL COMMENT 'Owning workspace',
    version_id BIGINT NOT NULL COMMENT 'Public credential descriptor',
    nonce BINARY(12) NOT NULL COMMENT 'Unique AES-GCM nonce',
    ciphertext BLOB NOT NULL COMMENT 'Encrypted JSON with authentication tag',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement flag' CHECK (deleted IN (0, 1)),
    created_by BIGINT NOT NULL COMMENT 'Account that created this row',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Account that last updated this row',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)
        COMMENT 'Last modification in UTC',
    UNIQUE (workspace_id, id),
    UNIQUE (workspace_id, version_id),
    UNIQUE (nonce),
    CONSTRAINT fk_credential_secrets_workspace FOREIGN KEY (workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_credential_secrets_version_id FOREIGN KEY (workspace_id, version_id)
        REFERENCES asset_versions(workspace_id, id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
  COMMENT='Authenticated ciphertext for each credential revision';

CREATE TABLE IF NOT EXISTS table_copies (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Internal row number',
    workspace_id BIGINT NOT NULL COMMENT 'Owning workspace',
    public_id VARCHAR(45) NOT NULL COMMENT 'Opaque external UUID',
    revision BIGINT NOT NULL COMMENT 'Optimistic edit sequence',
    expires_at DATETIME(6) NOT NULL COMMENT 'Expiry timestamp in UTC',
    row_data JSON NOT NULL COMMENT 'Current validated table rows',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement flag' CHECK (deleted IN (0, 1)),
    created_by BIGINT NOT NULL COMMENT 'Account that created this row',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Account that last updated this row',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)
        COMMENT 'Last modification in UTC',
    UNIQUE (workspace_id, id),
    UNIQUE (workspace_id, public_id),
    KEY (workspace_id, created_by, expires_at),
    CHECK (revision > 0),
    CONSTRAINT fk_table_copies_workspace FOREIGN KEY (workspace_id) REFERENCES workspaces(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
  COMMENT='Editor-private working copies of static datasets';

CREATE TABLE IF NOT EXISTS manual_tests (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Internal row number',
    workspace_id BIGINT NOT NULL COMMENT 'Owning workspace',
    public_id VARCHAR(45) NOT NULL COMMENT 'Opaque external UUID',
    publication_id BIGINT NOT NULL COMMENT 'Published case to verify',
    assignee_id BIGINT NOT NULL COMMENT 'Only account allowed to record observations',
    title VARCHAR(200) NOT NULL COMMENT 'Assignment title',
    revision BIGINT NOT NULL COMMENT 'Optimistic edit sequence',
    steps JSON NOT NULL COMMENT 'Ordered immutable instructions',
    observations JSON NOT NULL COMMENT 'Step results indexed by zero-based position',
    outcome VARCHAR(16) NULL COMMENT 'Immutable terminal result after completion',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement flag' CHECK (deleted IN (0, 1)),
    created_by BIGINT NOT NULL COMMENT 'Account that created this row',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Account that last updated this row',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)
        COMMENT 'Last modification in UTC',
    UNIQUE (workspace_id, id),
    UNIQUE (workspace_id, public_id),
    CHECK (revision > 0),
    CHECK (outcome IN ('PASSED','FAILED','BLOCKED')),
    CONSTRAINT fk_manual_tests_workspace FOREIGN KEY (workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_manual_tests_publication_id FOREIGN KEY (workspace_id, publication_id)
        REFERENCES publications(workspace_id, id),
    CONSTRAINT fk_manual_tests_assignee_id FOREIGN KEY (assignee_id) REFERENCES accounts(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
  COMMENT='Frozen manual instructions and observations';

CREATE TABLE IF NOT EXISTS defects (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Internal row number',
    workspace_id BIGINT NOT NULL COMMENT 'Owning workspace',
    public_id VARCHAR(45) NOT NULL COMMENT 'Opaque external UUID',
    manual_id BIGINT NULL COMMENT 'Failed or blocked manual source',
    attempt_id BIGINT NULL COMMENT 'Failed automated attempt',
    title VARCHAR(200) NOT NULL COMMENT 'Description of failure',
    revision BIGINT NOT NULL COMMENT 'Optimistic edit sequence',
    state VARCHAR(16) NOT NULL COMMENT 'Current resolution state',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement flag' CHECK (deleted IN (0, 1)),
    created_by BIGINT NOT NULL COMMENT 'Account that created this row',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Account that last updated this row',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)
        COMMENT 'Last modification in UTC',
    UNIQUE (workspace_id, id),
    UNIQUE (workspace_id, public_id),
    CHECK ((manual_id IS NULL) <> (attempt_id IS NULL)),
    CHECK (state IN ('OPEN','CLOSED')),
    CHECK (revision > 0),
    CONSTRAINT fk_defects_workspace FOREIGN KEY (workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_defects_manual_id FOREIGN KEY (workspace_id, manual_id)
        REFERENCES manual_tests(workspace_id, id),
    CONSTRAINT fk_defects_attempt_id FOREIGN KEY (workspace_id, attempt_id)
        REFERENCES attempts(workspace_id, id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
  COMMENT='Defects tied to an original failed execution';

CREATE TABLE IF NOT EXISTS defect_attachments (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Internal row number',
    workspace_id BIGINT NOT NULL COMMENT 'Owning workspace',
    public_id VARCHAR(45) NOT NULL COMMENT 'Opaque external UUID',
    defect_id BIGINT NOT NULL COMMENT 'Owning defect',
    filename VARCHAR(255) NOT NULL COMMENT 'Original filename',
    content MEDIUMBLOB NOT NULL COMMENT 'Original attachment bytes',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement flag' CHECK (deleted IN (0, 1)),
    created_by BIGINT NOT NULL COMMENT 'Account that created this row',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Account that last updated this row',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)
        COMMENT 'Last modification in UTC',
    UNIQUE (workspace_id, id),
    UNIQUE (workspace_id, public_id),
    UNIQUE (workspace_id, defect_id, filename),
    CONSTRAINT fk_defect_attachments_workspace FOREIGN KEY (workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_defect_attachments_defect_id FOREIGN KEY (workspace_id, defect_id)
        REFERENCES defects(workspace_id, id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
  COMMENT='Private supporting files for defect registration';

CREATE TABLE IF NOT EXISTS retests (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Internal row number',
    workspace_id BIGINT NOT NULL COMMENT 'Owning workspace',
    public_id VARCHAR(45) NOT NULL COMMENT 'Opaque external UUID',
    defect_id BIGINT NOT NULL COMMENT 'Original defect',
    manual_id BIGINT NULL COMMENT 'New manual execution',
    attempt_id BIGINT NULL COMMENT 'New automated execution',
    outcome VARCHAR(16) NOT NULL COMMENT 'Preserved verification outcome',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement flag' CHECK (deleted IN (0, 1)),
    created_by BIGINT NOT NULL COMMENT 'Account that created this row',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Account that last updated this row',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)
        COMMENT 'Last modification in UTC',
    UNIQUE (workspace_id, id),
    UNIQUE (workspace_id, public_id),
    CHECK ((manual_id IS NULL) <> (attempt_id IS NULL)),
    UNIQUE (workspace_id, defect_id, manual_id),
    UNIQUE (workspace_id, defect_id, attempt_id),
    CONSTRAINT fk_retests_workspace FOREIGN KEY (workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_retests_defect_id FOREIGN KEY (workspace_id, defect_id)
        REFERENCES defects(workspace_id, id),
    CONSTRAINT fk_retests_manual_id FOREIGN KEY (workspace_id, manual_id)
        REFERENCES manual_tests(workspace_id, id),
    CONSTRAINT fk_retests_attempt_id FOREIGN KEY (workspace_id, attempt_id)
        REFERENCES attempts(workspace_id, id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
  COMMENT='Append-only retest history with exact execution links';
