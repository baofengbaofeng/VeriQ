-- The target stays offline. Every new machine needs fresh enrollment and human review.
-- Never turn unknown execution into a release or reuse a pre-disaster authorization.
START TRANSACTION;
UPDATE veriq_sessions SET deleted=1 WHERE deleted=0;
UPDATE veriq_desktop_grants SET deleted=1 WHERE deleted=0;
UPDATE veriq_mcp_grants SET deleted=1 WHERE deleted=0;
UPDATE veriq_access_links SET deleted=1 WHERE deleted=0;
UPDATE veriq_ci_tokens SET deleted=1 WHERE deleted=0;
UPDATE veriq_execution_plans SET enabled=0, revision=revision+1 WHERE enabled=1;
UPDATE veriq_runtimes SET epoch=epoch+1, enrolled=0, token_hash=RANDOM_BYTES(32);
UPDATE veriq_attempts SET cancel=1, capacity='QUARANTINED', phase='STOPPING' WHERE capacity='HELD';
UPDATE veriq_capacity_reservations SET state='QUARANTINED' WHERE state='HELD';
UPDATE veriq_capacity_pools SET frozen=1;
UPDATE veriq_jobs SET state='QUARANTINED' WHERE state NOT IN ('CLOSED','CANCELLED');
UPDATE veriq_compilations SET state='FAILED', diagnostics='["RECOVERY_REVIEW_REQUIRED"]'
    WHERE state IN ('QUEUED','COMPILING');
COMMIT;
