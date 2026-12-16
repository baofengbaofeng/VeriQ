-- One local generation per owner boot, independent of the server lease.
-- Observing status does not require a write.
CREATE TABLE snapshot_epoch (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    generation INTEGER NOT NULL CHECK (generation >= 0)
) STRICT;
INSERT INTO snapshot_epoch VALUES (1, 0);
PRAGMA user_version=6;
