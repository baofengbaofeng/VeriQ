CREATE TABLE IF NOT EXISTS publication_reviews (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal review identity',
    workspace_id BIGINT NOT NULL COMMENT 'Owning workspace',
    compilation_id BIGINT NOT NULL COMMENT 'Frozen compilation input',
    request_key VARCHAR(45) NOT NULL COMMENT 'Submitter operation UUID',
    input_hash BINARY(32) NOT NULL COMMENT 'Canonical input including workspace, author and ordered dependency identifiers',
    decision VARCHAR(10) NOT NULL COMMENT 'Approval state' CHECK(decision IN ('PENDING','APPROVED','REJECTED')),
    reviewer_id BIGINT NULL COMMENT 'Approving or rejecting administrator',
    decision_key VARCHAR(45) NULL COMMENT 'Reviewer operation UUID',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Submitting employee',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Last acting employee',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated at',
    UNIQUE(workspace_id,compilation_id),
    UNIQUE(workspace_id,created_by,request_key),
    UNIQUE(workspace_id,reviewer_id,decision_key),
    INDEX(workspace_id,decision,id),
    CHECK((decision='PENDING' AND reviewer_id IS NULL AND decision_key IS NULL) OR
        (decision<>'PENDING' AND reviewer_id IS NOT NULL AND decision_key IS NOT NULL)),
    CONSTRAINT fk_review_input FOREIGN KEY(workspace_id,compilation_id) REFERENCES compilations(workspace_id,id),
    CONSTRAINT fk_review_author FOREIGN KEY(created_by) REFERENCES accounts(id),
    CONSTRAINT fk_review_decider FOREIGN KEY(reviewer_id) REFERENCES accounts(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Publication submission and review receipts';
