-- Only a positive acknowledgement advances this cursor. The server can also
-- confirm a longer prefix after a lost response or an Agent crash.
CREATE TABLE upload_queue (
    attempt TEXT NOT NULL REFERENCES attempt_journal(attempt),
    sha256 TEXT NOT NULL CHECK(length(sha256)=64),
    size_bytes INTEGER NOT NULL CHECK(size_bytes BETWEEN 1 AND 134217728),
    confirmed_bytes INTEGER NOT NULL CHECK(confirmed_bytes BETWEEN 0 AND size_bytes),
    chunks TEXT NOT NULL CHECK(json_valid(chunks)),
    sealed INTEGER NOT NULL CHECK(sealed IN (0,1)),
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY(attempt,sha256)
);
PRAGMA user_version=2;
