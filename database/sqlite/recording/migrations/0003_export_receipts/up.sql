CREATE TABLE veriq_recording_exports (
    session_id TEXT PRIMARY KEY NOT NULL,
    owner_key TEXT NOT NULL,
    digest BLOB NOT NULL CHECK (length(digest) = 32),
    script_text TEXT,
    created_at INTEGER NOT NULL DEFAULT (unixepoch()),
    confirmed_at INTEGER,
    CHECK ((script_text IS NULL) = (confirmed_at IS NOT NULL))
) STRICT;
CREATE INDEX veriq_pending_exports ON veriq_recording_exports(owner_key,created_at,session_id)
    WHERE confirmed_at IS NULL;
PRAGMA user_version=3;
