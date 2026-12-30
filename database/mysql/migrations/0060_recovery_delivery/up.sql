ALTER TABLE veriq_account_security
    ADD COLUMN mail_generation BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Fences late recovery mail replies',
    ADD COLUMN mail_state VARCHAR(8) NOT NULL DEFAULT 'IDLE'
        COMMENT 'Self-service delivery, separate from admin grants',
    ADD COLUMN mail_deadline DATETIME(6) NULL COMMENT 'End of the current SMTP handoff lease',
    ADD CONSTRAINT recovery_mail_state CHECK (mail_state IN ('IDLE','SENDING','UNKNOWN','SENT')),
    ADD CONSTRAINT recovery_mail_lease CHECK ((mail_state='SENDING') = (mail_deadline IS NOT NULL)),
    ADD INDEX recovery_expired (mail_state,mail_deadline);
