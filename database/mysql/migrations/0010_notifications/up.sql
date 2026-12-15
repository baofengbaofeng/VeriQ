CREATE TABLE IF NOT EXISTS notification_cursors (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal cursor identity',
    account_id BIGINT NOT NULL UNIQUE COMMENT 'Inbox owner and delivery lock',
    through_seq BIGINT NOT NULL DEFAULT 0 COMMENT 'Last assigned per-account delivery number',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Creating principal',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created at',
    updated_by BIGINT NOT NULL COMMENT 'Last acting principal',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated at',
    CONSTRAINT fk_notification_cursor_owner FOREIGN KEY(account_id) REFERENCES accounts(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Serialize inbox delivery and read markers per principal';

CREATE TABLE IF NOT EXISTS account_notifications (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal receipt identity',
    public_id CHAR(36) NOT NULL UNIQUE COMMENT 'Public notification identifier',
    workspace_id BIGINT NOT NULL COMMENT 'Scope of the originating object',
    account_id BIGINT NOT NULL COMMENT 'Sole recipient',
    sequence_no BIGINT NOT NULL COMMENT 'Account delivery order',
    kind VARCHAR(24) NOT NULL COMMENT 'Business notification type',
    link_id BIGINT NULL COMMENT 'Invitation reference only, never a credential',
    turn_id BIGINT NULL COMMENT 'Private AI reply reference',
    run_id BIGINT NULL COMMENT 'Formal execution reference',
    occurred_at DATETIME(6) NOT NULL COMMENT 'Business event time in UTC',
    read_at DATETIME(6) NULL COMMENT 'First acknowledged read time',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement flag' CHECK(deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'Creating principal',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Created at',
    updated_by BIGINT NOT NULL COMMENT 'Last acting principal',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Updated at',
    UNIQUE(account_id,sequence_no),
    UNIQUE(account_id,link_id),
    UNIQUE(account_id,turn_id),
    UNIQUE(account_id,kind,run_id),
    INDEX(account_id,occurred_at,sequence_no),
    CHECK((kind='WORKSPACE_INVITED' AND link_id IS NOT NULL AND turn_id IS NULL AND run_id IS NULL)
       OR (kind='AGENT_REPLY' AND link_id IS NULL AND turn_id IS NOT NULL AND run_id IS NULL)
       OR (kind IN ('RUN_STARTED','RUN_FINISHED') AND link_id IS NULL AND turn_id IS NULL AND run_id IS NOT NULL)),
    CONSTRAINT fk_notice_workspace FOREIGN KEY(workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_notice_owner FOREIGN KEY(account_id) REFERENCES accounts(id),
    CONSTRAINT fk_notice_link FOREIGN KEY(workspace_id,link_id) REFERENCES access_links(workspace_id,id),
    CONSTRAINT fk_notice_turn FOREIGN KEY(workspace_id,turn_id) REFERENCES turns(workspace_id,id),
    CONSTRAINT fk_notice_run FOREIGN KEY(workspace_id,run_id) REFERENCES runs(workspace_id,id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Per-account notifications resolved against live grants and business objects';
