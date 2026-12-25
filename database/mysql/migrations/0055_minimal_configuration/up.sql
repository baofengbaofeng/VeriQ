-- Keep previous sealed profiles and publication history for recovery.
INSERT INTO veriq_config_groups(group_key,risk) VALUES ('SMTP','restricted')
ON DUPLICATE KEY UPDATE group_key=veriq_config_groups.group_key;

UPDATE veriq_config_groups SET deleted=1,updated_by=0
WHERE deleted=0 AND group_key IN (
    'METADATA_RETENTION_DAYS','AUTO_ARCHIVE_DAYS','HTTP_DATASET_MAX_PAGES',
    'AI_TARGETS','AI_PROVIDERS','EVIDENCE_TARGETS','EVIDENCE_DATABASE_TARGETS',
    'HTTP_DATASETS','EVIDENCE_SOURCES','ASSET_SOURCES','DELIVERY_TARGETS',
    'INVITATION_SMTP','RECOVERY_SMTP'
);

-- Cancel unclaimed automatic requests only. Never touch runs, evidence,
-- manual requests or leases for cleanup already in progress.
DELETE FROM veriq_run_archives
WHERE created_by=0 AND state='QUEUED' AND lease_until IS NULL;
