-- Editable local snapshots scoped to an authenticated editor.
CREATE TABLE recording_drafts (
    -- Private monotonically allocated row number.
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    -- Canonical origin, user and workspace tuple.
    owner_key TEXT NOT NULL,
    -- The editor keeps this draft UUID across title changes.
    business_id TEXT NOT NULL,
    -- Reject saves based on a superseded local revision.
    revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
    -- Display name retained for the draft picker.
    title TEXT NOT NULL,
    -- Search the normalized title without changing its displayed spelling.
    title_search TEXT NOT NULL,
    -- The embedded draft identifier must match the indexed business key.
    body TEXT NOT NULL CHECK(json_valid(body) AND json_extract(body,'$.id') IS business_id),
    -- Retire the row without reusing its local identity.
    deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0,1)),
    -- Record the local identity responsible for insertion.
    created_by TEXT NOT NULL,
    -- Preserve the original creation time across later edits.
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    -- Retain the last writer separately from the original creator.
    updated_by TEXT NOT NULL,
    -- Use UTC for the most recent local modification.
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX unq_recording_drafts_identity ON recording_drafts(owner_key,business_id);
CREATE INDEX idx_recording_drafts_title ON recording_drafts(owner_key,title,business_id);
INSERT INTO sqlite_sequence(name,seq) VALUES('recording_drafts',9999);

-- Completed imports of the WebView local draft directory.
CREATE TABLE recording_migrations (
    -- Private monotonically allocated row number.
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    -- Canonical origin, user and workspace tuple.
    owner_key TEXT NOT NULL,
    -- Only advance this format after the legacy import completes.
    version INTEGER NOT NULL CHECK(version=1),
    -- Retire the row without reusing its local identity.
    deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0,1)),
    -- Record the local identity responsible for insertion.
    created_by TEXT NOT NULL,
    -- Preserve the original creation time across later edits.
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    -- Retain the last writer separately from the original creator.
    updated_by TEXT NOT NULL,
    -- Use UTC for the most recent local modification.
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX unq_recording_migrations_identity ON recording_migrations(owner_key);
INSERT INTO sqlite_sequence(name,seq) VALUES('recording_migrations',9999);

-- Unreadable legacy entries without their private content.
CREATE TABLE recording_migration_issues (
    -- Private monotonically allocated row number.
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    -- Canonical origin, user and workspace tuple.
    owner_key TEXT NOT NULL,
    -- Identifier of the damaged source record.
    business_id TEXT NOT NULL,
    -- Retire the row without reusing its local identity.
    deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0,1)),
    -- Record the local identity responsible for insertion.
    created_by TEXT NOT NULL,
    -- Preserve the original creation time across later edits.
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    -- Retain the last writer separately from the original creator.
    updated_by TEXT NOT NULL,
    -- Use UTC for the most recent local modification.
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX unq_recording_migration_issues_identity ON recording_migration_issues(owner_key,business_id);
INSERT INTO sqlite_sequence(name,seq) VALUES('recording_migration_issues',9999);

PRAGMA user_version = 1;
