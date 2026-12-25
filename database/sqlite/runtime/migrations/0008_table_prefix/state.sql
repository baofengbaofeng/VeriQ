ALTER TABLE desired_state RENAME TO veriq_desired_state;
ALTER TABLE pending_claim RENAME TO veriq_pending_claim;
ALTER TABLE attempt_journal RENAME TO veriq_attempt_journal;
ALTER TABLE offline_queue RENAME TO veriq_offline_queue;
ALTER TABLE upload_queue RENAME TO veriq_upload_queue;
ALTER TABLE offline_receipts RENAME TO veriq_offline_receipts;
ALTER TABLE snapshot_epoch RENAME TO veriq_snapshot_epoch;
PRAGMA user_version=8;
