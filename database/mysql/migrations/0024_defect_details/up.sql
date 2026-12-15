-- Keep the name stable so both clauses can be replayed after interrupted DDL.
ALTER TABLE defects DROP CHECK defects_chk_3,
    ADD CONSTRAINT defects_chk_3 CHECK (state IN ('OPEN','IN_PROGRESS','READY_FOR_RETEST','CLOSED'));

CREATE TABLE IF NOT EXISTS defect_details (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Defect registration receipt',
    workspace_id BIGINT NOT NULL COMMENT 'Owning workspace',
    request_id VARCHAR(45) NOT NULL COMMENT 'Registration request or internal backfill key',
    input_hash BINARY(32) NOT NULL COMMENT 'Canonical submitted content digest',
    defect_id BIGINT NULL COMMENT 'Original failure, set before commit',
    description TEXT NOT NULL COMMENT 'Observed failure description',
    issue_key VARCHAR(100) NOT NULL COMMENT 'External tracker reference',
    selected_retest BIGINT NULL COMMENT 'Currently selected verification record',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Registering employee',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Issued in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Last writer',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated in UTC',
    UNIQUE (workspace_id,created_by,request_id),
    UNIQUE (workspace_id,defect_id),
    CONSTRAINT fk_dd_defect FOREIGN KEY(workspace_id,defect_id) REFERENCES defects(workspace_id,id),
    CONSTRAINT fk_dd_retest FOREIGN KEY(workspace_id,selected_retest) REFERENCES retests(workspace_id,id),
    CONSTRAINT fk_dd_actor FOREIGN KEY(workspace_id,created_by) REFERENCES memberships(workspace_id,account_id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='External links and defect submission receipts';
