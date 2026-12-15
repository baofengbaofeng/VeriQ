-- A stopped process still owns its slot until the server acknowledges release.
-- Closed or post-stop delivery rows keep the original slot for diagnostics.
ALTER TABLE attempt_journal ADD COLUMN released INTEGER NOT NULL DEFAULT 0
    CHECK (released=0 OR (released=1 AND phase IN ('SETTLING','CLOSED') AND terminal IS NOT NULL));
DROP INDEX occupied_slot;
CREATE UNIQUE INDEX occupied_slot ON attempt_journal(slot) WHERE phase!='CLOSED' AND released=0;
PRAGMA user_version=3;
