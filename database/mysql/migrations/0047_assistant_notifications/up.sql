-- Streamed model calls and workspace Assistant calls have independent primary keys.
ALTER TABLE account_notifications
    DROP CHECK account_notifications_chk_2,
    ADD COLUMN assistant_turn_id BIGINT NULL COMMENT 'Workspace Assistant reply reference' AFTER turn_id,
    ADD UNIQUE KEY uq_notice_assistant(account_id,assistant_turn_id),
    ADD CONSTRAINT fk_notice_assistant FOREIGN KEY(workspace_id,assistant_turn_id)
        REFERENCES assistant_turns(workspace_id,id),
    ADD CONSTRAINT ck_notice_origin CHECK(
       (kind='WORKSPACE_INVITED' AND link_id IS NOT NULL AND run_id IS NULL AND turn_id IS NULL AND assistant_turn_id IS NULL)
       OR (kind='AGENT_REPLY' AND link_id IS NULL AND run_id IS NULL AND ((turn_id IS NULL) <> (assistant_turn_id IS NULL)))
       OR (kind IN ('RUN_STARTED','RUN_FINISHED') AND link_id IS NULL AND run_id IS NOT NULL AND turn_id IS NULL AND assistant_turn_id IS NULL));
