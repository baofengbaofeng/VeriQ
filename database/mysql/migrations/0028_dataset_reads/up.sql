CREATE TABLE IF NOT EXISTS dataset_reads (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Read operation',
    workspace_id BIGINT NOT NULL COMMENT 'Authorization boundary',
    attempt_id BIGINT NOT NULL COMMENT 'Online managed attempt',
    request_key VARCHAR(45) NOT NULL COMMENT 'One request per execution phase and resolved arguments',
    dataset_version VARCHAR(45) NOT NULL COMMENT 'Pinned HTTP dataset version',
    policy VARCHAR(32) NOT NULL COMMENT 'Live phase or frozen snapshot',
    input_hash BINARY(32) NOT NULL COMMENT 'Keyed argument digest, never clear parameters',
    response_hash BINARY(32) NULL COMMENT 'Digest of length-delimited original page bytes',
    page_count INT NULL COMMENT 'Number of completed pages',
    row_count INT NULL COMMENT 'Number of mapped rows',
    observed_at DATETIME(6) NULL COMMENT 'Successful read time UTC, null if unconfirmed',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retired' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Run initiator',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Reservation time UTC',
    updated_by BIGINT NOT NULL COMMENT 'Last authorized writer',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Receipt time UTC',
    UNIQUE(workspace_id,attempt_id,request_key),
    INDEX dataset_read_retention(created_at),
    CONSTRAINT fk_read_attempt FOREIGN KEY(workspace_id,attempt_id) REFERENCES attempts(workspace_id,id),
    CHECK(policy='LIVE_PER_PHASE'),
    CHECK((observed_at IS NULL AND response_hash IS NULL AND page_count IS NULL AND row_count IS NULL) OR
          (observed_at IS NOT NULL AND response_hash IS NOT NULL AND page_count IS NOT NULL AND page_count>0 AND row_count IS NOT NULL AND row_count BETWEEN 0 AND 10000))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='HTTP dataset read receipts without response bodies, replay unavailable';
