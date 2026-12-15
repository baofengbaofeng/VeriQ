ALTER TABLE authoring_resources
    MODIFY resource_key VARCHAR(200) NOT NULL COMMENT 'Stable workspace key validated against the editor contract',
    MODIFY kind VARCHAR(45) NOT NULL COMMENT 'Typed document family';

CREATE TABLE IF NOT EXISTS draft_validations (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal validation identity',
    workspace_id BIGINT NOT NULL COMMENT 'Owning workspace',
    resource_id BIGINT NOT NULL COMMENT 'Target resource',
    draft_id BIGINT NOT NULL COMMENT 'Exact draft under validation',
    compilation_id BIGINT NOT NULL COMMENT 'Fenced compiler queue entry',
    candidate_id VARCHAR(45) NOT NULL COMMENT 'Deterministic candidate version UUID',
    source_hash BINARY(32) NOT NULL COMMENT 'Canonical snapshot digest',
    receipt_id VARCHAR(45) NULL UNIQUE COMMENT 'Successful managed validation proof',
    bundle_hash BINARY(32) NULL COMMENT 'Digest of verified compiled object',
    validated_at DATETIME(6) NULL COMMENT 'Validation completion in UTC',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Validation author',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Updating principal',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Last update time in UTC',
    UNIQUE(workspace_id,resource_id,id),
    UNIQUE(workspace_id,compilation_id),
    CHECK((receipt_id IS NULL AND bundle_hash IS NULL AND validated_at IS NULL) OR (receipt_id IS NOT NULL AND bundle_hash IS NOT NULL AND validated_at IS NOT NULL)),
    CONSTRAINT fk_validation_draft FOREIGN KEY(workspace_id,resource_id,draft_id) REFERENCES authoring_drafts(workspace_id,resource_id,id),
    CONSTRAINT fk_validation_job FOREIGN KEY(workspace_id,compilation_id) REFERENCES compilations(workspace_id,id),
    CONSTRAINT fk_validation_author FOREIGN KEY(created_by) REFERENCES accounts(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Immutable editor inputs with one managed proof per successful job';

CREATE TABLE IF NOT EXISTS resource_versions (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal version identity',
    workspace_id BIGINT NOT NULL COMMENT 'Owning workspace',
    public_id VARCHAR(45) NOT NULL UNIQUE COMMENT 'Frozen candidate UUID',
    resource_id BIGINT NOT NULL COMMENT 'Versioned resource',
    version_no BIGINT NOT NULL COMMENT 'Monotone publication number' CHECK(version_no>0),
    validation_id BIGINT NOT NULL COMMENT 'Validated draft and compiled object',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Approving publisher',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Publication time in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Updating principal',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Last update time in UTC',
    UNIQUE(workspace_id,id),
    UNIQUE(workspace_id,resource_id,version_no),
    UNIQUE(workspace_id,resource_id,validation_id),
    CONSTRAINT fk_version_validation FOREIGN KEY(workspace_id,resource_id,validation_id) REFERENCES draft_validations(workspace_id,resource_id,id),
    CONSTRAINT fk_version_approver FOREIGN KEY(created_by) REFERENCES accounts(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Published immutable editor versions';

CREATE TABLE IF NOT EXISTS resource_dependencies (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal reference identity',
    workspace_id BIGINT NOT NULL COMMENT 'Owning workspace',
    version_id BIGINT NOT NULL COMMENT 'Published resource version',
    dependency_id BIGINT NOT NULL COMMENT 'Referenced immutable version in the same workspace',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Approving publisher',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Updating principal',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Last update time in UTC',
    UNIQUE(workspace_id,version_id,dependency_id),
    CHECK(version_id<>dependency_id),
    CONSTRAINT fk_version_consumer FOREIGN KEY(workspace_id,version_id) REFERENCES resource_versions(workspace_id,id),
    CONSTRAINT fk_version_dependency FOREIGN KEY(workspace_id,dependency_id) REFERENCES resource_versions(workspace_id,id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Transitive dependency closure at publication';
