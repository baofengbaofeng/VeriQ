-- The target stays offline. Every new machine needs fresh enrollment and human review.
-- Never turn unknown execution into a release or reuse a pre-disaster authorization.
START TRANSACTION;
UPDATE sessions SET deleted=1 WHERE deleted=0;
UPDATE desktop_grants SET deleted=1 WHERE deleted=0;
UPDATE mcp_grants SET deleted=1 WHERE deleted=0;
UPDATE access_links SET deleted=1 WHERE deleted=0;
UPDATE ci_tokens SET deleted=1 WHERE deleted=0;
UPDATE execution_plans SET enabled=0, revision=revision+1 WHERE enabled=1;
UPDATE runtimes SET epoch=epoch+1, enrolled=0, token_hash=RANDOM_BYTES(32);
UPDATE attempts SET cancel=1, capacity='QUARANTINED', phase='STOPPING' WHERE capacity='HELD';
UPDATE capacity_reservations SET state='QUARANTINED' WHERE state='HELD';
UPDATE capacity_pools SET frozen=1;
UPDATE jobs SET state='QUARANTINED' WHERE state NOT IN ('CLOSED','CANCELLED');
UPDATE compilations SET state='FAILED', diagnostics='["RECOVERY_REVIEW_REQUIRED"]'
    WHERE state IN ('QUEUED','COMPILING');
COMMIT;
