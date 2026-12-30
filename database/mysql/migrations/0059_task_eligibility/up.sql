ALTER TABLE veriq_assistant_tasks
    ADD COLUMN eligibility_failures TINYINT UNSIGNED NOT NULL DEFAULT 0
        COMMENT 'Consecutive authorization read failures before model dispatch';
