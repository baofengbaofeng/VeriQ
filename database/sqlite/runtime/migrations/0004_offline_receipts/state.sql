-- Keep the metadata acknowledgment across interruptions. The receipt on
-- offline_queue now means that all declared files have also been confirmed.
CREATE TABLE offline_receipts (
    id INTEGER PRIMARY KEY AUTOINCREMENT, -- Keep local ordering separate from the immutable server receipt.
    attempt TEXT NOT NULL UNIQUE REFERENCES offline_queue(attempt), -- Immutable local execution
    receipt TEXT NOT NULL UNIQUE, -- Server receipt for the exact manifest
    deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0,1)), -- Retirement flag
    created_by TEXT NOT NULL DEFAULT 'agent', -- Inserting actor
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, -- UTC insertion time
    updated_by TEXT NOT NULL DEFAULT 'agent', -- Last modifying actor
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP -- UTC modification time
) STRICT;
INSERT INTO sqlite_sequence(name,seq) VALUES ('offline_receipts',9999);
INSERT INTO offline_receipts(attempt,receipt)
    SELECT attempt,receipt FROM offline_queue WHERE receipt IS NOT NULL AND deleted=0;
UPDATE offline_queue SET receipt=NULL,updated_at=CURRENT_TIMESTAMP
    WHERE receipt IS NOT NULL AND deleted=0 AND json_array_length(report,'$.manifest.artifacts')>0;
CREATE INDEX offline_pending ON offline_queue(updated_at,id)
    WHERE deleted=0 AND report IS NOT NULL AND receipt IS NULL;
PRAGMA user_version=4;
