-- The worker locks a recipient's partition head until the inbox and outbox transaction commits.
CREATE TABLE IF NOT EXISTS inbox_stream_heads (
    workspace_id BIGINT NOT NULL COMMENT 'Workspace partition',
    account_id BIGINT NOT NULL COMMENT 'Recipient partition',
    last_seq BIGINT NOT NULL COMMENT 'Last assigned sequence' CHECK(last_seq>0),
    PRIMARY KEY(workspace_id,account_id),
    FOREIGN KEY(workspace_id) REFERENCES workspaces(id),
    FOREIGN KEY(account_id) REFERENCES accounts(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Workspace event watermarks';

CREATE TABLE IF NOT EXISTS inbox_stream_items (
    workspace_id BIGINT NOT NULL COMMENT 'Workspace partition',
    account_id BIGINT NOT NULL COMMENT 'Recipient partition',
    seq BIGINT NOT NULL COMMENT 'Committed partition order' CHECK(seq>0),
    inbox_id BIGINT NOT NULL UNIQUE COMMENT 'Immutable delivery',
    PRIMARY KEY(workspace_id,account_id,seq),
    FOREIGN KEY(workspace_id,account_id) REFERENCES inbox_stream_heads(workspace_id,account_id),
    FOREIGN KEY(workspace_id,inbox_id) REFERENCES inbox(workspace_id,id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Committed workspace events';

-- Run with publishers drained. Preserve the order of existing rows, including tombstones.
INSERT INTO inbox_stream_heads(workspace_id,account_id,last_seq)
SELECT workspace_id,account_id,COUNT(*) FROM inbox GROUP BY workspace_id,account_id
ON DUPLICATE KEY UPDATE last_seq=inbox_stream_heads.last_seq;

INSERT INTO inbox_stream_items(workspace_id,account_id,seq,inbox_id)
SELECT workspace_id,account_id,ROW_NUMBER() OVER(PARTITION BY workspace_id,account_id ORDER BY id),id
FROM inbox
ON DUPLICATE KEY UPDATE inbox_id=inbox_stream_items.inbox_id;
