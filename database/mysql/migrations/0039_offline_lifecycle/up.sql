CREATE TABLE IF NOT EXISTS offline_upload_generations (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Lifecycle record for one private namespace',
    workspace_id BIGINT NOT NULL DEFAULT 0 COMMENT 'Owning workspace',
    upload_id BIGINT NOT NULL DEFAULT 0 COMMENT 'Manifest declaration, stable across restarts',
    namespace VARCHAR(45) NOT NULL DEFAULT '' COMMENT 'Immutable upload generation UUID',
    generation BIGINT NOT NULL DEFAULT 0 COMMENT 'Sequence within one declaration' CHECK (generation>0),
    phase VARCHAR(16) NOT NULL DEFAULT '' COMMENT 'Staging lifecycle'
        CHECK (phase IN ('ACTIVE','QUARANTINED','RECLAIMING','RECLAIMED','SEALED')),
    last_activity_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Last authorized transfer activity UTC',
    device_state VARCHAR(16) NOT NULL DEFAULT '' COMMENT 'Last observed device state'
        CHECK (device_state IN ('ONLINE','OFFLINE','REVOKED')),
    device_epoch BIGINT NOT NULL DEFAULT 0 COMMENT 'Runtime epoch at observation',
    review_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Next state review or retry UTC',
    retired_chunks JSON NOT NULL COMMENT 'Immutable reserved chunk digests captured before detach',
    next_index INT NOT NULL DEFAULT 0 COMMENT 'Retired object cursor, including uncommitted assembled copy',
    revision BIGINT NOT NULL DEFAULT 1 COMMENT 'Cleanup lease fence',
    created_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Initiating runtime or migration zero',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created UTC',
    updated_by BIGINT NOT NULL DEFAULT 0 COMMENT 'Last runtime or maintenance zero',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)
        COMMENT 'Updated UTC',
    UNIQUE KEY unq_offline_namespace (namespace),
    UNIQUE KEY unq_offline_generation (upload_id,generation),
    INDEX idx_offline_generation_upload (workspace_id,upload_id),
    INDEX idx_offline_review (phase,review_at,id),
    CONSTRAINT fk_offline_generation_upload FOREIGN KEY (workspace_id,upload_id)
        REFERENCES offline_uploads(workspace_id,id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Offline staging generations and recoverable cleanup';

-- Adopt interrupted transfers, including a first chunk reserved before a crash.
INSERT INTO offline_upload_generations (
    workspace_id,upload_id,namespace,generation,phase,last_activity_at,device_state,device_epoch,
    review_at,retired_chunks
)
SELECT f.workspace_id,f.id,f.public_id,1,'ACTIVE',f.updated_at,
    CASE WHEN d.deleted=1 OR d.enrolled=0 THEN 'REVOKED'
         WHEN d.last_seen>UTC_TIMESTAMP(6)-INTERVAL 15 SECOND THEN 'ONLINE' ELSE 'OFFLINE' END,
    d.epoch,f.updated_at+INTERVAL 7 DAY,JSON_ARRAY()
FROM offline_uploads f JOIN runtimes d ON d.workspace_id=f.workspace_id AND d.id=f.created_by
WHERE f.sealed=0 AND f.deleted=0 AND JSON_LENGTH(f.chunks)>0
    AND NOT EXISTS (SELECT 1 FROM offline_upload_generations g WHERE g.upload_id=f.id);
