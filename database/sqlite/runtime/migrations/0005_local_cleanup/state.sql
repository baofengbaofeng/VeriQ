-- Receipt and terminal history remain immutable. Only disposable local
-- payload directories of a confirmed online attempt can be retired.
ALTER TABLE attempt_journal ADD COLUMN cleanup_state TEXT NOT NULL DEFAULT 'KEPT'
    CHECK(cleanup_state IN ('KEPT','REMOVING','RETRY','CLEANED'));
ALTER TABLE attempt_journal ADD COLUMN cleanup_at TEXT;
CREATE INDEX local_cleanup_due ON attempt_journal(updated_at,id)
    WHERE phase='CLOSED' AND released=1 AND deleted=0 AND receipt IS NOT NULL AND cleanup_state!='CLEANED';
PRAGMA user_version=5;
