CREATE TABLE IF NOT EXISTS ai_budgets (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal row number',
    workspace_id BIGINT NOT NULL COMMENT 'Authorization boundary',
    provider VARCHAR(100) NOT NULL COMMENT 'Installation model alias',
    token_limit BIGINT NOT NULL COMMENT 'Lifetime ceiling for this workspace',
    reserved BIGINT NOT NULL DEFAULT 0 COMMENT 'Tokens held for running calls',
    spent BIGINT NOT NULL DEFAULT 0 COMMENT 'Settled tokens',
    max_output INT NOT NULL COMMENT 'Per call completion cap',
    revision BIGINT NOT NULL COMMENT 'Policy revision',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK (deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Creating account',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time',
    updated_by BIGINT NOT NULL COMMENT 'Last updating account',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Update time',
    UNIQUE(workspace_id,id),
    CONSTRAINT fk_ai_budgets_workspace_id FOREIGN KEY (workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_ai_budgets_created_by FOREIGN KEY (created_by) REFERENCES accounts(id),
    UNIQUE(workspace_id),
    CHECK(reserved>=0 AND spent>=0 AND token_limit>=reserved+spent),
    CHECK(max_output BETWEEN 1 AND 128000)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Workspace provider and token allowance';

CREATE TABLE IF NOT EXISTS conversations (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal row number',
    workspace_id BIGINT NOT NULL COMMENT 'Authorization boundary',
    public_id VARCHAR(45) NOT NULL UNIQUE COMMENT 'External identifier',
    title VARCHAR(200) NOT NULL COMMENT 'Private title',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK (deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Creating account',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time',
    updated_by BIGINT NOT NULL COMMENT 'Last updating account',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Update time',
    UNIQUE(workspace_id,id),
    CONSTRAINT fk_conversations_workspace_id FOREIGN KEY (workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_conversations_created_by FOREIGN KEY (created_by) REFERENCES accounts(id),
    INDEX(workspace_id,created_by,id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Private employee conversations';

CREATE TABLE IF NOT EXISTS turns (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal row number',
    workspace_id BIGINT NOT NULL COMMENT 'Authorization boundary',
    public_id VARCHAR(45) NOT NULL UNIQUE COMMENT 'External identifier',
    conversation_id BIGINT NOT NULL COMMENT 'Private owner session',
    request_key VARCHAR(45) NOT NULL COMMENT 'Client retry key',
    digest BINARY(32) NOT NULL COMMENT 'Retry payload fingerprint',
    purpose VARCHAR(16) NOT NULL COMMENT 'Analysis or generation',
    prompt TEXT NOT NULL COMMENT 'User approved question',
    answer MEDIUMTEXT NULL COMMENT 'Visible assistant response',
    state VARCHAR(16) NOT NULL COMMENT 'Turn status',
    deadline DATETIME(6) NOT NULL COMMENT 'Latest completion time',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK (deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Creating account',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time',
    updated_by BIGINT NOT NULL COMMENT 'Last updating account',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Update time',
    UNIQUE(workspace_id,id),
    CONSTRAINT fk_turns_workspace_id FOREIGN KEY (workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_turns_created_by FOREIGN KEY (created_by) REFERENCES accounts(id),
    CONSTRAINT fk_turns_conversation_id FOREIGN KEY (workspace_id,conversation_id) REFERENCES conversations(workspace_id,id),
    UNIQUE(conversation_id,request_key),
    INDEX(workspace_id,state,deadline),
    CHECK(state IN ('RUNNING','COMPLETED','INCOMPLETE','FAILED','EXPIRED'))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Visible user requests and final assistant answers';

CREATE TABLE IF NOT EXISTS model_attempts (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal row number',
    workspace_id BIGINT NOT NULL COMMENT 'Authorization boundary',
    turn_id BIGINT NOT NULL COMMENT 'One call per accepted turn',
    provider VARCHAR(100) NOT NULL COMMENT 'Installation model alias',
    model VARCHAR(200) NOT NULL COMMENT 'Exact provider model',
    context_digest BINARY(32) NOT NULL COMMENT 'Approved preview fingerprint',
    usage_tokens BIGINT NULL COMMENT 'Provider reported tokens',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK (deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Creating account',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time',
    updated_by BIGINT NOT NULL COMMENT 'Last updating account',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Update time',
    UNIQUE(workspace_id,id),
    CONSTRAINT fk_model_attempts_workspace_id FOREIGN KEY (workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_model_attempts_created_by FOREIGN KEY (created_by) REFERENCES accounts(id),
    CONSTRAINT fk_model_attempts_turn_id FOREIGN KEY (workspace_id,turn_id) REFERENCES turns(workspace_id,id),
    UNIQUE(turn_id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Provider dispatch fence and usage';

CREATE TABLE IF NOT EXISTS budget_entries (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal row number',
    workspace_id BIGINT NOT NULL COMMENT 'Authorization boundary',
    turn_id BIGINT NOT NULL COMMENT 'Billable turn',
    reserved BIGINT NOT NULL COMMENT 'Initial token hold',
    charged BIGINT NULL COMMENT 'Null until settled',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK (deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Creating account',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time',
    updated_by BIGINT NOT NULL COMMENT 'Last updating account',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Update time',
    UNIQUE(workspace_id,id),
    CONSTRAINT fk_budget_entries_workspace_id FOREIGN KEY (workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_budget_entries_created_by FOREIGN KEY (created_by) REFERENCES accounts(id),
    CONSTRAINT fk_budget_entries_turn_id FOREIGN KEY (workspace_id,turn_id) REFERENCES turns(workspace_id,id),
    UNIQUE(turn_id),
    CHECK(reserved>0 AND (charged IS NULL OR charged BETWEEN 0 AND reserved))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Reservation and settlement ledger';

CREATE TABLE IF NOT EXISTS turn_events (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal row number',
    workspace_id BIGINT NOT NULL COMMENT 'Authorization boundary',
    turn_id BIGINT NOT NULL COMMENT 'Private turn',
    ordinal INT NOT NULL COMMENT 'One based delivery cursor',
    content TEXT NOT NULL COMMENT 'Visible text only',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK (deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Creating account',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time',
    updated_by BIGINT NOT NULL COMMENT 'Last updating account',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Update time',
    UNIQUE(workspace_id,id),
    CONSTRAINT fk_turn_events_workspace_id FOREIGN KEY (workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_turn_events_created_by FOREIGN KEY (created_by) REFERENCES accounts(id),
    CONSTRAINT fk_turn_events_turn_id FOREIGN KEY (workspace_id,turn_id) REFERENCES turns(workspace_id,id),
    UNIQUE(turn_id,ordinal)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Replayable public answer deltas';

CREATE TABLE IF NOT EXISTS mcp_grants (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal row number',
    workspace_id BIGINT NOT NULL COMMENT 'Authorization boundary',
    public_id VARCHAR(45) NOT NULL UNIQUE COMMENT 'External identifier',
    token_hash BINARY(32) NOT NULL UNIQUE COMMENT 'Digest of bearer token',
    membership_revision BIGINT NOT NULL COMMENT 'Authorized role version',
    expires_at DATETIME(6) NOT NULL COMMENT 'Expiry time',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK (deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Creating account',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time',
    updated_by BIGINT NOT NULL COMMENT 'Last updating account',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Update time',
    UNIQUE(workspace_id,id),
    CONSTRAINT fk_mcp_grants_workspace_id FOREIGN KEY (workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_mcp_grants_created_by FOREIGN KEY (created_by) REFERENCES accounts(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Short lived employee workspace grants for MCP';

CREATE TABLE IF NOT EXISTS approvals (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal row number',
    workspace_id BIGINT NOT NULL COMMENT 'Authorization boundary',
    public_id VARCHAR(45) NOT NULL UNIQUE COMMENT 'External identifier',
    grant_id BIGINT NULL COMMENT 'Required originating MCP grant or null for Web',
    manual_id BIGINT NOT NULL COMMENT 'Failed manual test',
    target_revision BIGINT NOT NULL COMMENT 'Reviewed assignment version',
    membership_revision BIGINT NOT NULL COMMENT 'Original owner permission version',
    title VARCHAR(200) NOT NULL COMMENT 'Proposed defect title',
    digest BINARY(32) NOT NULL COMMENT 'Reviewed change fingerprint',
    state VARCHAR(16) NOT NULL COMMENT 'Approval stage',
    expires_at DATETIME(6) NOT NULL COMMENT 'Latest permitted consumption',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK (deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Creating account',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time',
    updated_by BIGINT NOT NULL COMMENT 'Last updating account',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Update time',
    UNIQUE(workspace_id,id),
    CONSTRAINT fk_approvals_workspace_id FOREIGN KEY (workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_approvals_created_by FOREIGN KEY (created_by) REFERENCES accounts(id),
    CONSTRAINT fk_approvals_manual_id FOREIGN KEY (workspace_id,manual_id) REFERENCES manual_tests(workspace_id,id),
    CONSTRAINT fk_approvals_grant_id FOREIGN KEY (workspace_id,grant_id) REFERENCES mcp_grants(workspace_id,id),
    CHECK(state IN ('PENDING','APPROVED','REJECTED','APPLIED'))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Single use defect creation proposals';

CREATE TABLE IF NOT EXISTS tool_receipts (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal row number',
    workspace_id BIGINT NOT NULL COMMENT 'Authorization boundary',
    approval_id BIGINT NOT NULL COMMENT 'Approval consumed exactly once',
    receipt JSON NOT NULL COMMENT 'Minimal business receipt',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Soft deletion flag' CHECK (deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Creating account',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time',
    updated_by BIGINT NOT NULL COMMENT 'Last updating account',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Update time',
    UNIQUE(workspace_id,id),
    CONSTRAINT fk_tool_receipts_workspace_id FOREIGN KEY (workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_tool_receipts_created_by FOREIGN KEY (created_by) REFERENCES accounts(id),
    CONSTRAINT fk_tool_receipts_approval_id FOREIGN KEY (workspace_id,approval_id) REFERENCES approvals(workspace_id,id),
    UNIQUE(approval_id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Committed outcomes of approved tool calls';
