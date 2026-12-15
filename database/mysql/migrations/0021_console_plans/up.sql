ALTER TABLE execution_plans MODIFY next_at DATETIME(6) NULL COMMENT 'Next daily UTC trigger or null for a manual console plan';
CREATE TABLE IF NOT EXISTS console_plans (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Console definition number',
    workspace_id BIGINT NOT NULL COMMENT 'Workspace',
    plan_id BIGINT NOT NULL COMMENT 'Underlying execution plan',
    overlap_policy VARCHAR(10) NOT NULL COMMENT 'Concurrent trigger handling' CHECK(overlap_policy IN ('QUEUE','REJECT','SKIP')),
    retries INT NOT NULL COMMENT 'Safe retry ceiling' CHECK(retries BETWEEN 0 AND 1),
    devices JSON NOT NULL COMMENT 'Ordered runtime UUIDs',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Plan creator',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Editor',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated in UTC',
    UNIQUE(workspace_id,plan_id),
    CONSTRAINT fk_console_policy_plan FOREIGN KEY(workspace_id,plan_id) REFERENCES execution_plans(workspace_id,id),
    CHECK(JSON_TYPE(devices)='ARRAY' AND JSON_LENGTH(devices) BETWEEN 1 AND 20)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Workspace console trigger policy';

CREATE TABLE IF NOT EXISTS console_triggers (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Trigger ordering',
    workspace_id BIGINT NOT NULL COMMENT 'Workspace',
    plan_id BIGINT NOT NULL COMMENT 'Source plan',
    run_id BIGINT NOT NULL COMMENT 'Frozen run',
    request_key VARCHAR(45) NOT NULL COMMENT 'Caller idempotency key',
    request_hash BINARY(32) NOT NULL COMMENT 'Principal and immutable request digest',
    decision VARCHAR(10) NOT NULL COMMENT 'Trigger result' CHECK(decision IN ('ENQUEUED','SKIPPED')),
    devices JSON NOT NULL COMMENT 'Immutable admitted runtime UUIDs',
    retries INT NOT NULL COMMENT 'Safe retry ceiling' CHECK(retries BETWEEN 0 AND 1),
    cancelled TINYINT NOT NULL DEFAULT 0 COMMENT 'Suppress further dispatch and automatic retry' CHECK(cancelled IN (0,1)),
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Initiator',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Last actor',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated in UTC',
    UNIQUE(workspace_id,request_key),
    UNIQUE(workspace_id,run_id),
    INDEX(workspace_id,plan_id,id),
    CONSTRAINT fk_console_trigger_plan FOREIGN KEY(workspace_id,plan_id) REFERENCES console_plans(workspace_id,plan_id),
    CONSTRAINT fk_console_trigger_run FOREIGN KEY(workspace_id,run_id) REFERENCES runs(workspace_id,id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Console run dispatch and replay receipts';
