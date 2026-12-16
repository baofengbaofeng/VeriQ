-- Settling attempts remain visible after another attempt takes their slot.
CREATE INDEX idx_active_slots ON attempt_journal(slot) WHERE phase!='CLOSED';
PRAGMA user_version=7;
