-- The original desktop audit store had no user_version.
CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, occurred TEXT NOT NULL,
    delivered INTEGER NOT NULL DEFAULT 0 CHECK(delivered IN (0,1)),
    action TEXT NOT NULL CHECK(action IN ('localAgentRead','localAgentWrite','select')),
    outcome TEXT NOT NULL CHECK(outcome IN ('success','failure','denied','aborted')));
ALTER TABLE events RENAME TO veriq_events;
PRAGMA user_version=1;
