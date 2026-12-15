-- Editable local snapshots scoped to an authenticated editor.
CREATE TABLE recording_drafts (
    -- Private monotonically allocated row number.
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    -- Canonical origin, user and workspace tuple.
    owner_key TEXT NOT NULL,
    -- Stable editor UUID.
    business_id TEXT NOT NULL,
    -- Optimistic write generation.
    revision INTEGER NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
    -- Display name retained for the draft picker.
    title TEXT NOT NULL,
    -- Unicode lowercase search key.
    title_search TEXT NOT NULL,
    -- Validated editable snapshot.
    body TEXT NOT NULL CHECK(json_valid(body) AND json_extract(body,'$.id') IS business_id),
    -- Logical retirement flag.
    deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0,1)),
    -- Creating actor.
    created_by TEXT NOT NULL,
    -- Creation instant in UTC.
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    -- Last writing actor.
    updated_by TEXT NOT NULL,
    -- Last write instant in UTC.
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
    -- Last completed import format.
    version INTEGER NOT NULL CHECK(version=1),
    -- Logical retirement flag.
    deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0,1)),
    -- Creating actor.
    created_by TEXT NOT NULL,
    -- Creation instant in UTC.
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    -- Last writing actor.
    updated_by TEXT NOT NULL,
    -- Last write instant in UTC.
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
    -- Logical retirement flag.
    deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0,1)),
    -- Creating actor.
    created_by TEXT NOT NULL,
    -- Creation instant in UTC.
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    -- Last writing actor.
    updated_by TEXT NOT NULL,
    -- Last write instant in UTC.
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX unq_recording_migration_issues_identity ON recording_migration_issues(owner_key,business_id);
INSERT INTO sqlite_sequence(name,seq) VALUES('recording_migration_issues',9999);

PRAGMA user_version = 1;
