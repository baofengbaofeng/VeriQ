CREATE TABLE IF NOT EXISTS veriq_file_versions (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal identity',
    workspace_id BIGINT NOT NULL DEFAULT 0 COMMENT 'Owning workspace',
    file_id BIGINT NOT NULL DEFAULT 0 COMMENT 'Immutable input file',
    root_id BIGINT NOT NULL DEFAULT 0 COMMENT 'First version and serialization lock',
    version_no BIGINT NOT NULL DEFAULT 1 COMMENT 'Sequence within this file' CHECK(version_no>=1),
    origin VARCHAR(16) NOT NULL DEFAULT 'STEP_FILE' COMMENT 'Upload location' CHECK(origin IN ('STEP_FILE','LIBRARY')),
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retired with all versions' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Creating account',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time UTC',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Last actor',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Last change UTC',
    UNIQUE KEY unq_file_version(workspace_id,file_id),
    UNIQUE KEY unq_file_revision(workspace_id,root_id,version_no),
    CONSTRAINT fk_file_version FOREIGN KEY(workspace_id,file_id) REFERENCES veriq_step_files(workspace_id,id),
    CONSTRAINT fk_file_root FOREIGN KEY(workspace_id,root_id) REFERENCES veriq_step_files(workspace_id,id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Workspace input file history';

INSERT INTO veriq_file_versions(workspace_id,file_id,root_id,created_by,created_at,updated_by,updated_at)
SELECT f.workspace_id,f.id,f.id,f.created_by,f.created_at,f.updated_by,f.updated_at FROM veriq_step_files f
WHERE f.deleted=0 AND NOT EXISTS(SELECT 1 FROM veriq_file_versions v WHERE v.workspace_id=f.workspace_id AND v.file_id=f.id);
