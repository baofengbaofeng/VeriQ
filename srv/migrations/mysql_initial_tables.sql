CREATE TABLE `veriq_agent_default_providers` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `source_row_id` bigint NOT NULL DEFAULT '0' COMMENT
    'Internal identifier of the source row represented by this relation.',
  `default_provider_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated default provider.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_agent_default_providers_source_row_id` (`source_row_id`),
  KEY `idx_agent_default_providers_default_provider_id` (`default_provider_id`),
  CONSTRAINT `fk_agent_default_providers_default_provider_id` FOREIGN KEY (`default_provider_id`) REFERENCES
    `veriq_ai_providers` (`business_id`),
  CONSTRAINT `fk_agent_default_providers_source_row_id` FOREIGN KEY (`source_row_id`) REFERENCES
    `veriq_agent_settings` (`id`) ON DELETE CASCADE,
  CONSTRAINT `ck_agent_default_providers_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Agent default providers records managed by VeriQ.'

CREATE TABLE `veriq_agent_form_receipts` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `turn_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated turn.',
  `action` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Action recorded for this row.',
  `target_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated target.',
  `revision` bigint NOT NULL DEFAULT '0' COMMENT 'Revision recorded for this row.',
  `has_revision` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the revision value is present.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_agent_form_receipts_business_id` (`business_id`),
  KEY `idx_agent_form_receipts_turn_id_created_at_business_id` (`turn_id`,`created_at`,`business_id`),
  CONSTRAINT `fk_agent_form_receipts_turn_id` FOREIGN KEY (`turn_id`) REFERENCES `veriq_agent_turns`
    (`business_id`),
  CONSTRAINT `ck_agent_form_receipts_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_agent_form_receipts_optional_revision` CHECK (((`has_revision` in (0,1)) and ((`has_revision` = 1)
    or (`revision` = 0))))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Agent form receipts records managed by VeriQ.'

CREATE TABLE `veriq_agent_selected_providers` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `source_row_id` bigint NOT NULL DEFAULT '0' COMMENT
    'Internal identifier of the source row represented by this relation.',
  `agent_provider_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated agent provider.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_agent_selected_providers_source_row_id` (`source_row_id`),
  KEY `idx_agent_selected_providers_agent_provider_id` (`agent_provider_id`),
  CONSTRAINT `fk_agent_selected_providers_agent_provider_id` FOREIGN KEY (`agent_provider_id`) REFERENCES
    `veriq_ai_providers` (`business_id`),
  CONSTRAINT `fk_agent_selected_providers_source_row_id` FOREIGN KEY (`source_row_id`) REFERENCES
    `veriq_agent_settings` (`id`) ON DELETE CASCADE,
  CONSTRAINT `ck_agent_selected_providers_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Agent selected providers records managed by VeriQ.'

CREATE TABLE `veriq_agent_sessions` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `user_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated user.',
  `title` varchar(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL DEFAULT '' COMMENT
    'Human-readable title of this record.',
  `archived` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Archived recorded for this row.',
  `title_locked` tinyint(1) NOT NULL DEFAULT '1' COMMENT 'Title locked recorded for this row.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_agent_sessions_business_id` (`business_id`),
  KEY `idx_agent_sessions_user_id` (`user_id`),
  KEY `idx_agent_sessions_workspace_id_user_id_archived_cr_35dcf2417573`
    (`workspace_id`,`user_id`,`archived`,`created_at`,`business_id`),
  CONSTRAINT `fk_agent_sessions_user_id` FOREIGN KEY (`user_id`) REFERENCES `veriq_users` (`business_id`),
  CONSTRAINT `fk_agent_sessions_workspace_id` FOREIGN KEY (`workspace_id`) REFERENCES `veriq_workspaces`
    (`business_id`),
  CONSTRAINT `ck_agent_sessions_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Agent sessions records managed by VeriQ.'

CREATE TABLE `veriq_agent_settings` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `default_provider_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated default provider.',
  `agent_provider_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated agent provider.',
  `has_default_provider_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT
    'Whether the default provider ID value is present.',
  `has_agent_provider_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the agent provider ID value is present.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_agent_settings_workspace_id` (`workspace_id`),
  KEY `idx_agent_settings_default_provider_id` (`default_provider_id`),
  KEY `idx_agent_settings_agent_provider_id` (`agent_provider_id`),
  CONSTRAINT `fk_agent_settings_workspace_id` FOREIGN KEY (`workspace_id`) REFERENCES `veriq_workspaces`
    (`business_id`),
  CONSTRAINT `ck_agent_settings_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_agent_settings_optional_agent_provider_id` CHECK (((`has_agent_provider_id` in (0,1)) and
    ((`has_agent_provider_id` = 1) or (length(`agent_provider_id`) = 0)))),
  CONSTRAINT `ck_agent_settings_optional_default_provider_id` CHECK (((`has_default_provider_id` in (0,1)) and
    ((`has_default_provider_id` = 1) or (length(`default_provider_id`) = 0))))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Agent settings records managed by VeriQ.'

CREATE TABLE `veriq_agent_tasks` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `session_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated session.',
  `run_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated run.',
  `request_id` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated request.',
  `mode` varchar(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Mode recorded for this row.',
  `state` varchar(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'State recorded for this row.',
  `error_code` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Error code recorded for this row.',
  `analysis_requested` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Analysis requested recorded for this row.',
  `analysis_attempt_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated analysis attempt.',
  `analysis` json DEFAULT NULL COMMENT 'Analysis recorded for this row.',
  `next_check_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT
    'UTC time of the next check event.',
  `has_error_code` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the error code value is present.',
  `has_analysis_attempt_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT
    'Whether the analysis attempt ID value is present.',
  `has_next_check_at` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the next check at value is present.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_agent_tasks_session_id_request_id_mode` (`session_id`,`request_id`,`mode`),
  UNIQUE KEY `unq_agent_tasks_business_id` (`business_id`),
  KEY `idx_agent_tasks_run_id` (`run_id`),
  KEY `idx_agent_tasks_session_id_created_at_business_id` (`session_id`,`created_at`,`business_id`),
  KEY `idx_agent_tasks_analysis_attempt_id` (`analysis_attempt_id`),
  KEY `idx_agent_tasks_next_check_at_business_id` (`next_check_at`,`business_id`),
  KEY `idx_agent_tasks_has_next_check_at_next_check_at_business_id`
    (`has_next_check_at`,`next_check_at`,`business_id`),
  CONSTRAINT `fk_agent_tasks_run_id` FOREIGN KEY (`run_id`) REFERENCES `veriq_runs` (`business_id`),
  CONSTRAINT `fk_agent_tasks_session_id` FOREIGN KEY (`session_id`) REFERENCES `veriq_agent_sessions`
    (`business_id`),
  CONSTRAINT `ck_agent_tasks_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_agent_tasks_optional_analysis_attempt_id` CHECK (((`has_analysis_attempt_id` in (0,1)) and
    ((`has_analysis_attempt_id` = 1) or (length(`analysis_attempt_id`) = 0)))),
  CONSTRAINT `ck_agent_tasks_optional_error_code` CHECK (((`has_error_code` in (0,1)) and ((`has_error_code` = 1) or
    (length(`error_code`) = 0)))),
  CONSTRAINT `ck_agent_tasks_optional_next_check_at` CHECK (((`has_next_check_at` in (0,1)) and
    ((`has_next_check_at` = 1) or (`next_check_at` = _utf8mb4'1970-01-01 00:00:00.000000'))))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Agent tasks records managed by VeriQ.'

CREATE TABLE `veriq_agent_turn_providers` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `source_row_id` bigint NOT NULL DEFAULT '0' COMMENT
    'Internal identifier of the source row represented by this relation.',
  `provider_revision` int NOT NULL DEFAULT '0' COMMENT 'Provider revision recorded for this row.',
  `provider_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated provider.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_agent_turn_providers_source_row_id` (`source_row_id`),
  KEY `idx_agent_turn_providers_provider_id` (`provider_id`),
  CONSTRAINT `fk_agent_turn_providers_provider_id` FOREIGN KEY (`provider_id`) REFERENCES `veriq_ai_providers`
    (`business_id`),
  CONSTRAINT `fk_agent_turn_providers_source_row_id` FOREIGN KEY (`source_row_id`) REFERENCES `veriq_agent_turns`
    (`id`) ON DELETE CASCADE,
  CONSTRAINT `ck_agent_turn_providers_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Agent turn providers records managed by VeriQ.'

CREATE TABLE `veriq_agent_turn_runs` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `source_row_id` bigint NOT NULL DEFAULT '0' COMMENT
    'Internal identifier of the source row represented by this relation.',
  `related_run_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated related run.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_agent_turn_runs_source_row_id` (`source_row_id`),
  KEY `idx_agent_turn_runs_related_run_id` (`related_run_id`),
  CONSTRAINT `fk_agent_turn_runs_related_run_id` FOREIGN KEY (`related_run_id`) REFERENCES `veriq_runs`
    (`business_id`),
  CONSTRAINT `fk_agent_turn_runs_source_row_id` FOREIGN KEY (`source_row_id`) REFERENCES `veriq_agent_turns` (`id`)
    ON DELETE CASCADE,
  CONSTRAINT `ck_agent_turn_runs_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Agent turn runs records managed by VeriQ.'

CREATE TABLE `veriq_agent_turns` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `session_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated session.',
  `request_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated request.',
  `attempt_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated attempt.',
  `provider_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated provider.',
  `provider_revision` int NOT NULL DEFAULT '0' COMMENT 'Provider revision recorded for this row.',
  `related_run_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated related run.',
  `text` text CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL COMMENT 'Text recorded for this row.',
  `status` varchar(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Status recorded for this row.',
  `reply` text CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs COMMENT 'Reply recorded for this row.',
  `error_code` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Error code recorded for this row.',
  `proposal` json DEFAULT NULL COMMENT 'Proposal recorded for this row.',
  `receipt` json DEFAULT NULL COMMENT 'Receipt recorded for this row.',
  `thinking` text CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs COMMENT 'Thinking recorded for this row.',
  `steps` json DEFAULT NULL COMMENT 'Steps recorded for this row.',
  `reasoning_summary` text CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs COMMENT
    'Reasoning summary recorded for this row.',
  `attachments` json DEFAULT NULL COMMENT 'Attachments recorded for this row.',
  `attachment_fingerprint` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Attachment fingerprint recorded for this row.',
  `delegation_mode` varchar(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Delegation mode recorded for this row.',
  `workspace_capability` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Workspace capability recorded for this row.',
  `has_attempt_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the attempt ID value is present.',
  `has_provider_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the provider ID value is present.',
  `has_provider_revision` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the provider revision value is present.',
  `has_related_run_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the related run ID value is present.',
  `has_error_code` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the error code value is present.',
  `has_attachment_fingerprint` tinyint(1) NOT NULL DEFAULT '0' COMMENT
    'Whether the attachment fingerprint value is present.',
  `has_delegation_mode` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the delegation mode value is present.',
  `has_workspace_capability` tinyint(1) NOT NULL DEFAULT '0' COMMENT
    'Whether the workspace capability value is present.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_agent_turns_session_id_request_id` (`session_id`,`request_id`),
  UNIQUE KEY `unq_agent_turns_business_id` (`business_id`),
  KEY `idx_agent_turns_provider_id` (`provider_id`),
  KEY `idx_agent_turns_related_run_id` (`related_run_id`),
  KEY `idx_agent_turns_session_id_created_at_business_id` (`session_id`,`created_at`,`business_id`),
  CONSTRAINT `fk_agent_turns_session_id` FOREIGN KEY (`session_id`) REFERENCES `veriq_agent_sessions`
    (`business_id`),
  CONSTRAINT `ck_agent_turn_provider` CHECK (((`has_provider_id` = 0) = (`has_provider_revision` = 0))),
  CONSTRAINT `ck_agent_turn_status` CHECK ((`status` in (_ascii'RUNNING',_ascii'COMPLETED',_ascii'FAILED'))),
  CONSTRAINT `ck_agent_turns_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_agent_turns_optional_attachment_fingerprint` CHECK (((`has_attachment_fingerprint` in (0,1)) and
    ((`has_attachment_fingerprint` = 1) or (length(`attachment_fingerprint`) = 0)))),
  CONSTRAINT `ck_agent_turns_optional_attempt_id` CHECK (((`has_attempt_id` in (0,1)) and ((`has_attempt_id` = 1) or
    (length(`attempt_id`) = 0)))),
  CONSTRAINT `ck_agent_turns_optional_delegation_mode` CHECK (((`has_delegation_mode` in (0,1)) and
    ((`has_delegation_mode` = 1) or (length(`delegation_mode`) = 0)))),
  CONSTRAINT `ck_agent_turns_optional_error_code` CHECK (((`has_error_code` in (0,1)) and ((`has_error_code` = 1) or
    (length(`error_code`) = 0)))),
  CONSTRAINT `ck_agent_turns_optional_provider_id` CHECK (((`has_provider_id` in (0,1)) and ((`has_provider_id` = 1)
    or (length(`provider_id`) = 0)))),
  CONSTRAINT `ck_agent_turns_optional_provider_revision` CHECK (((`has_provider_revision` in (0,1)) and
    ((`has_provider_revision` = 1) or (`provider_revision` = 0)))),
  CONSTRAINT `ck_agent_turns_optional_related_run_id` CHECK (((`has_related_run_id` in (0,1)) and
    ((`has_related_run_id` = 1) or (length(`related_run_id`) = 0)))),
  CONSTRAINT `ck_agent_turns_optional_workspace_capability` CHECK (((`has_workspace_capability` in (0,1)) and
    ((`has_workspace_capability` = 1) or (length(`workspace_capability`) = 0))))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Agent turns records managed by VeriQ.'

CREATE TABLE `veriq_ai_generations` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `provider_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated provider.',
  `actor_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated actor.',
  `request_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated request.',
  `request_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the request value.',
  `month` varchar(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL DEFAULT '' COMMENT
    'Month recorded for this row.',
  `status` varchar(45) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL DEFAULT '' COMMENT
    'Status recorded for this row.',
  `purpose` varchar(45) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL DEFAULT '' COMMENT
    'Purpose recorded for this row.',
  `reserved_micros` bigint NOT NULL DEFAULT '0' COMMENT 'Reserved micros recorded for this row.',
  `cost_micros` bigint NOT NULL DEFAULT '0' COMMENT 'Cost micros recorded for this row.',
  `data` json NOT NULL COMMENT 'Data recorded for this row.',
  `has_cost_micros` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the cost micros value is present.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_ai_generations_workspace_id_request_id` (`workspace_id`,`request_id`),
  UNIQUE KEY `unq_ai_generations_business_id` (`business_id`),
  KEY `idx_ai_generations_provider_id` (`provider_id`),
  KEY `idx_ai_generations_actor_id` (`actor_id`),
  KEY `idx_ai_generations_workspace_id_created_at_business_id` (`workspace_id`,`created_at`,`business_id`),
  CONSTRAINT `fk_ai_generations_actor_id` FOREIGN KEY (`actor_id`) REFERENCES `veriq_users` (`business_id`),
  CONSTRAINT `fk_ai_generations_provider_id` FOREIGN KEY (`provider_id`) REFERENCES `veriq_ai_providers`
    (`business_id`),
  CONSTRAINT `fk_ai_generations_workspace_id` FOREIGN KEY (`workspace_id`) REFERENCES `veriq_workspaces`
    (`business_id`),
  CONSTRAINT `ck_ai_generations_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_ai_generations_optional_cost_micros` CHECK (((`has_cost_micros` in (0,1)) and ((`has_cost_micros` =
    1) or (`cost_micros` = 0))))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='AI generations records managed by VeriQ.'

CREATE TABLE `veriq_ai_providers` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `revision` int NOT NULL DEFAULT '0' COMMENT 'Revision recorded for this row.',
  `config` json NOT NULL COMMENT 'Config recorded for this row.',
  `enabled` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Enabled recorded for this row.',
  `key_id` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated key.',
  `key_version` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Key version recorded for this row.',
  `nonce` longblob NOT NULL DEFAULT (X'') COMMENT 'Nonce associated with the encrypted value.',
  `ciphertext` longblob NOT NULL DEFAULT (X'') COMMENT 'Authenticated ciphertext for the protected value.',
  `public_base_url` text CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL DEFAULT (_utf8mb4'') COMMENT
    'Public base URL used to reach the configured AI provider.',
  `has_public_base_url` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the public base URL value is present.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_ai_providers_business_id` (`business_id`),
  KEY `idx_ai_providers_workspace_id` (`workspace_id`),
  CONSTRAINT `fk_ai_providers_workspace_id` FOREIGN KEY (`workspace_id`) REFERENCES `veriq_workspaces`
    (`business_id`),
  CONSTRAINT `ck_ai_providers_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_ai_providers_optional_public_base_url` CHECK (((`has_public_base_url` in (0,1)) and
    ((`has_public_base_url` = 1) or (length(`public_base_url`) = 0))))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Model providers and encrypted connection settings.'

CREATE TABLE `veriq_artifact_deletions` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `sha256` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'SHA-256 recorded for this row.',
  `storage_backend` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL DEFAULT '' COMMENT
    'Storage backend recorded for this row.',
  `storage_incarnation` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Storage incarnation recorded for this row.',
  `deleted_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT 'UTC time of the deleted event.',
  `has_storage_incarnation` tinyint(1) NOT NULL DEFAULT '0' COMMENT
    'Whether the storage incarnation value is present.',
  `has_deleted_at` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the deleted at value is present.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_artifact_deletions_business_id` (`business_id`),
  KEY `idx_artifact_deletions_workspace_id_deleted_at` (`workspace_id`,`deleted_at`),
  KEY `idx_artifact_deletions_workspace_id_has_deleted_at_deleted_at`
    (`workspace_id`,`has_deleted_at`,`deleted_at`),
  CONSTRAINT `fk_artifact_deletions_workspace_id` FOREIGN KEY (`workspace_id`) REFERENCES `veriq_workspaces`
    (`business_id`),
  CONSTRAINT `ck_artifact_deletions_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_artifact_deletions_optional_deleted_at` CHECK (((`has_deleted_at` in (0,1)) and ((`has_deleted_at`
    = 1) or (`deleted_at` = _utf8mb4'1970-01-01 00:00:00.000000')))),
  CONSTRAINT `ck_artifact_deletions_optional_storage_incarnation` CHECK (((`has_storage_incarnation` in (0,1)) and
    ((`has_storage_incarnation` = 1) or (length(`storage_incarnation`) = 0))))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Artifact deletions records managed by VeriQ.'

CREATE TABLE `veriq_artifact_publications` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `sha256` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'SHA-256 recorded for this row.',
  `storage_backend` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL DEFAULT '' COMMENT
    'Storage backend recorded for this row.',
  `upload_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated upload.',
  `state` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL DEFAULT 'PENDING' COMMENT
    'State recorded for this row.',
  `offline_upload_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated offline upload.',
  `has_upload_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the upload ID value is present.',
  `has_offline_upload_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the offline upload ID value is present.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_artifact_publications_business_id` (`business_id`),
  KEY `idx_artifact_publications_upload_id` (`upload_id`),
  KEY `idx_artifact_publications_workspace_id_state_business_id` (`workspace_id`,`state`,`business_id`),
  KEY `idx_artifact_publications_workspace_id_offline_upload_id` (`workspace_id`,`offline_upload_id`),
  CONSTRAINT `fk_artifact_publications_workspace_id` FOREIGN KEY (`workspace_id`) REFERENCES `veriq_workspaces`
    (`business_id`),
  CONSTRAINT `ck_artifact_publications_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_artifact_publications_optional_offline_upload_id` CHECK (((`has_offline_upload_id` in (0,1)) and
    ((`has_offline_upload_id` = 1) or (length(`offline_upload_id`) = 0)))),
  CONSTRAINT `ck_artifact_publications_optional_upload_id` CHECK (((`has_upload_id` in (0,1)) and ((`has_upload_id`
    = 1) or (length(`upload_id`) = 0)))),
  CONSTRAINT `ck_publication_owner` CHECK (((`has_upload_id` = 0) <> (`has_offline_upload_id` = 0))),
  CONSTRAINT `ck_publication_state` CHECK ((`state` in (_utf8mb4'PENDING',_utf8mb4'COMMITTED',_utf8mb4'RETIRED')))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Artifact publications records managed by VeriQ.'

CREATE TABLE `veriq_artifacts` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `sha256` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'SHA-256 recorded for this row.',
  `content` longblob NOT NULL DEFAULT (X'') COMMENT 'Content recorded for this row.',
  `size_bytes` int NOT NULL DEFAULT '0' COMMENT 'Size size in bytes.',
  `media_type` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Media type recorded for this row.',
  `storage_backend` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL DEFAULT 'INLINE' COMMENT
    'Storage backend recorded for this row.',
  `storage_incarnation` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Storage incarnation recorded for this row.',
  `expired_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT 'UTC time of the expired event.',
  `deleted_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT 'UTC time of the deleted event.',
  `has_content` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the content value is present.',
  `has_storage_incarnation` tinyint(1) NOT NULL DEFAULT '0' COMMENT
    'Whether the storage incarnation value is present.',
  `has_expired_at` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the expired at value is present.',
  `has_deleted_at` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the deleted at value is present.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_artifacts_workspace_id_sha256` (`workspace_id`,`sha256`),
  KEY `idx_artifacts_workspace_id_created_at_sha256` (`workspace_id`,`created_at`,`sha256`),
  CONSTRAINT `fk_artifacts_workspace_id` FOREIGN KEY (`workspace_id`) REFERENCES `veriq_workspaces` (`business_id`),
  CONSTRAINT `ck_artifacts_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_artifacts_optional_content` CHECK (((`has_content` in (0,1)) and ((`has_content` = 1) or
    (length(`content`) = 0)))),
  CONSTRAINT `ck_artifacts_optional_deleted_at` CHECK (((`has_deleted_at` in (0,1)) and ((`has_deleted_at` = 1) or
    (`deleted_at` = _utf8mb4'1970-01-01 00:00:00.000000')))),
  CONSTRAINT `ck_artifacts_optional_expired_at` CHECK (((`has_expired_at` in (0,1)) and ((`has_expired_at` = 1) or
    (`expired_at` = _utf8mb4'1970-01-01 00:00:00.000000')))),
  CONSTRAINT `ck_artifacts_optional_storage_incarnation` CHECK (((`has_storage_incarnation` in (0,1)) and
    ((`has_storage_incarnation` = 1) or (length(`storage_incarnation`) = 0))))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Artifacts records managed by VeriQ.'

CREATE TABLE `veriq_attempt_events` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `attempt_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated attempt.',
  `sequence` bigint NOT NULL DEFAULT '0' COMMENT 'Sequence recorded for this row.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `event_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the event value.',
  `document` json NOT NULL COMMENT 'Document recorded for this row.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_attempt_events_attempt_id_sequence` (`attempt_id`,`sequence`),
  KEY `idx_attempt_events_workspace_id_attempt_id` (`workspace_id`,`attempt_id`),
  CONSTRAINT `fk_attempt_events_workspace_id_attempt_id` FOREIGN KEY (`workspace_id`, `attempt_id`) REFERENCES
    `veriq_attempts` (`workspace_id`, `business_id`),
  CONSTRAINT `ck_attempt_events_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Attempt events records managed by VeriQ.'

CREATE TABLE `veriq_attempt_uploads` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `attempt_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated attempt.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `sha256` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'SHA-256 recorded for this row.',
  `size_bytes` int NOT NULL DEFAULT '0' COMMENT 'Size size in bytes.',
  `metadata_json` json NOT NULL COMMENT 'JSON document for metadata.',
  `content` longblob NOT NULL DEFAULT (X'') COMMENT 'Content recorded for this row.',
  `complete` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Complete recorded for this row.',
  `expired_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT 'UTC time of the expired event.',
  `has_expired_at` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the expired at value is present.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_attempt_uploads_business_id` (`business_id`),
  KEY `idx_attempt_uploads_workspace_id_attempt_id` (`workspace_id`,`attempt_id`),
  KEY `idx_attempt_uploads_attempt_id` (`attempt_id`),
  CONSTRAINT `fk_attempt_uploads_workspace_id_attempt_id` FOREIGN KEY (`workspace_id`, `attempt_id`) REFERENCES
    `veriq_attempts` (`workspace_id`, `business_id`),
  CONSTRAINT `ck_attempt_uploads_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_attempt_uploads_optional_expired_at` CHECK (((`has_expired_at` in (0,1)) and ((`has_expired_at` =
    1) or (`expired_at` = _utf8mb4'1970-01-01 00:00:00.000000'))))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Attempt uploads records managed by VeriQ.'

CREATE TABLE `veriq_attempts` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `job_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated job.',
  `runtime_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated runtime.',
  `attempt_no` int NOT NULL DEFAULT '0' COMMENT 'Attempt no recorded for this row.',
  `snapshot_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the snapshot value.',
  `manifest_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the manifest value.',
  `lease_token_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the lease token value.',
  `fencing_token` bigint NOT NULL DEFAULT '0' COMMENT 'Fencing token recorded for this row.',
  `lease_expires_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT
    'UTC time of the lease expires event.',
  `activated_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT
    'UTC time of the activated event.',
  `phase` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Phase recorded for this row.',
  `outcome` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Outcome recorded for this row.',
  `capacity_state` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Capacity state recorded for this row.',
  `facts` json NOT NULL COMMENT 'Facts recorded for this row.',
  `finish_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the finish value.',
  `finish_receipt` json DEFAULT NULL COMMENT 'Finish receipt recorded for this row.',
  `last_sequence` bigint NOT NULL DEFAULT '0' COMMENT 'Last sequence recorded for this row.',
  `execution_provenance` json DEFAULT NULL COMMENT 'Execution provenance recorded for this row.',
  `finished_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT 'UTC time of the finished event.',
  `has_activated_at` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the activated at value is present.',
  `has_outcome` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the outcome value is present.',
  `has_finished_at` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the finished at value is present.',
  `has_finish_hash` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the finish hash value is present.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_attempts_job_id_attempt_no` (`job_id`,`attempt_no`),
  UNIQUE KEY `unq_attempts_workspace_id_business_id` (`workspace_id`,`business_id`),
  UNIQUE KEY `unq_attempts_workspace_id_business_id_runtime_id` (`workspace_id`,`business_id`,`runtime_id`),
  UNIQUE KEY `unq_attempts_workspace_id_job_id_business_id` (`workspace_id`,`job_id`,`business_id`),
  UNIQUE KEY `unq_attempts_workspace_id_job_id_business_id_runtime_id`
    (`workspace_id`,`job_id`,`business_id`,`runtime_id`),
  UNIQUE KEY `unq_attempts_business_id` (`business_id`),
  KEY `idx_attempts_runtime_id_workspace_id` (`runtime_id`,`workspace_id`),
  KEY `idx_attempts_workspace_id_manifest_hash` (`workspace_id`,`manifest_hash`),
  KEY `idx_attempts_workspace_id_snapshot_hash` (`workspace_id`,`snapshot_hash`),
  KEY `idx_attempts_workspace_id_phase_lease_expires_at_business_id`
    (`workspace_id`,`phase`,`lease_expires_at`,`business_id`),
  CONSTRAINT `fk_attempts_runtime_id_workspace_id` FOREIGN KEY (`runtime_id`, `workspace_id`) REFERENCES
    `veriq_runtime_bindings` (`runtime_id`, `workspace_id`),
  CONSTRAINT `fk_attempts_workspace_id_job_id` FOREIGN KEY (`workspace_id`, `job_id`) REFERENCES `veriq_jobs`
    (`workspace_id`, `business_id`),
  CONSTRAINT `fk_attempts_workspace_id_manifest_hash` FOREIGN KEY (`workspace_id`, `manifest_hash`) REFERENCES
    `veriq_artifacts` (`workspace_id`, `sha256`),
  CONSTRAINT `fk_attempts_workspace_id_snapshot_hash` FOREIGN KEY (`workspace_id`, `snapshot_hash`) REFERENCES
    `veriq_artifacts` (`workspace_id`, `sha256`),
  CONSTRAINT `ck_attempt_capacity_state` CHECK ((`capacity_state` in
    (_ascii'HELD',_ascii'QUARANTINED',_ascii'RELEASED'))),
  CONSTRAINT `ck_attempt_fence` CHECK (((`fencing_token` >= 1) and (`fencing_token` <= 9007199254740991))),
  CONSTRAINT `ck_attempt_phase` CHECK ((`phase` in
    (_ascii'LEASED',_ascii'PREPARING',_ascii'RUNNING',_ascii'CLEANING',_ascii'FINALIZING',_ascii'FINISHED'))),
  CONSTRAINT `ck_attempt_retry_bound` CHECK (((`attempt_no` >= 1) and (`attempt_no` <= 2))),
  CONSTRAINT `ck_attempts_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_attempts_optional_activated_at` CHECK (((`has_activated_at` in (0,1)) and ((`has_activated_at` = 1)
    or (`activated_at` = _utf8mb4'1970-01-01 00:00:00.000000')))),
  CONSTRAINT `ck_attempts_optional_finish_hash` CHECK (((`has_finish_hash` in (0,1)) and ((`has_finish_hash` = 1) or
    (length(`finish_hash`) = 0)))),
  CONSTRAINT `ck_attempts_optional_finished_at` CHECK (((`has_finished_at` in (0,1)) and ((`has_finished_at` = 1) or
    (`finished_at` = _utf8mb4'1970-01-01 00:00:00.000000')))),
  CONSTRAINT `ck_attempts_optional_outcome` CHECK (((`has_outcome` in (0,1)) and ((`has_outcome` = 1) or
    (length(`outcome`) = 0))))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Attempts records managed by VeriQ.'

CREATE TABLE `veriq_audit_logs` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `actor_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated actor.',
  `target_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated target.',
  `action` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Action recorded for this row.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `source_version_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated source version.',
  `has_actor_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the actor ID value is present.',
  `has_target_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the target ID value is present.',
  `has_workspace_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the workspace ID value is present.',
  `has_source_version_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the source version ID value is present.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_audit_logs_business_id` (`business_id`),
  KEY `idx_audit_logs_workspace_id` (`workspace_id`),
  CONSTRAINT `ck_audit_logs_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_audit_logs_optional_actor_id` CHECK (((`has_actor_id` in (0,1)) and ((`has_actor_id` = 1) or
    (length(`actor_id`) = 0)))),
  CONSTRAINT `ck_audit_logs_optional_source_version_id` CHECK (((`has_source_version_id` in (0,1)) and
    ((`has_source_version_id` = 1) or (length(`source_version_id`) = 0)))),
  CONSTRAINT `ck_audit_logs_optional_target_id` CHECK (((`has_target_id` in (0,1)) and ((`has_target_id` = 1) or
    (length(`target_id`) = 0)))),
  CONSTRAINT `ck_audit_logs_optional_workspace_id` CHECK (((`has_workspace_id` in (0,1)) and ((`has_workspace_id` =
    1) or (length(`workspace_id`) = 0))))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Audited operations, actors and outcomes for the installation and its workspaces.'

CREATE TABLE `veriq_audit_workspaces` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `source_row_id` bigint NOT NULL DEFAULT '0' COMMENT
    'Internal identifier of the source row represented by this relation.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_audit_workspaces_source_row_id` (`source_row_id`),
  KEY `idx_audit_workspaces_workspace_id` (`workspace_id`),
  CONSTRAINT `fk_audit_workspaces_source_row_id` FOREIGN KEY (`source_row_id`) REFERENCES `veriq_audit_logs` (`id`)
    ON DELETE CASCADE,
  CONSTRAINT `fk_audit_workspaces_workspace_id` FOREIGN KEY (`workspace_id`) REFERENCES `veriq_workspaces`
    (`business_id`),
  CONSTRAINT `ck_audit_workspaces_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Audit workspaces records managed by VeriQ.'

CREATE TABLE `veriq_auth_adapter_versions` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `content_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the content value.',
  `configuration` json NOT NULL COMMENT 'Configuration document for this record.',
  `revoked` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Revoked recorded for this row.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_auth_adapter_versions_business_id` (`business_id`),
  KEY `idx_auth_adapter_versions_workspace_id` (`workspace_id`),
  CONSTRAINT `fk_auth_adapter_versions_workspace_id` FOREIGN KEY (`workspace_id`) REFERENCES `veriq_workspaces`
    (`business_id`),
  CONSTRAINT `ck_auth_adapter_versions_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Auth adapter versions records managed by VeriQ.'

CREATE TABLE `veriq_bundle_exports` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `idempotency_key` varchar(200) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Idempotency key recorded for this row.',
  `actor_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated actor.',
  `request_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the request value.',
  `state` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL DEFAULT '' COMMENT
    'State recorded for this row.',
  `bundle_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated bundle.',
  `authority` json NOT NULL COMMENT 'Authority recorded for this row.',
  `has_bundle_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the bundle ID value is present.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_bundle_exports_workspace_id_idempotency_key` (`workspace_id`,`idempotency_key`),
  UNIQUE KEY `unq_bundle_exports_business_id` (`business_id`),
  KEY `idx_bundle_exports_actor_id` (`actor_id`),
  KEY `idx_bundle_exports_bundle_id` (`bundle_id`),
  CONSTRAINT `fk_bundle_exports_actor_id` FOREIGN KEY (`actor_id`) REFERENCES `veriq_users` (`business_id`),
  CONSTRAINT `fk_bundle_exports_workspace_id` FOREIGN KEY (`workspace_id`) REFERENCES `veriq_workspaces`
    (`business_id`),
  CONSTRAINT `ck_bundle_exports_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_bundle_exports_optional_bundle_id` CHECK (((`has_bundle_id` in (0,1)) and ((`has_bundle_id` = 1) or
    (length(`bundle_id`) = 0))))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Bundle exports records managed by VeriQ.'

CREATE TABLE `veriq_bundles` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `exported_by` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Exported by recorded for this row.',
  `manifest_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the manifest value.',
  `archive_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the archive value.',
  `snapshot_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the snapshot value.',
  `signature` longblob NOT NULL DEFAULT (X'') COMMENT 'Signature recorded for this row.',
  `contains_draft` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Contains draft recorded for this row.',
  `validation_status` varchar(45) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL DEFAULT '' COMMENT
    'Validation status recorded for this row.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_bundles_business_id` (`business_id`),
  KEY `idx_bundles_exported_by` (`exported_by`),
  KEY `idx_bundles_workspace_id` (`workspace_id`),
  CONSTRAINT `fk_bundles_exported_by` FOREIGN KEY (`exported_by`) REFERENCES `veriq_users` (`business_id`),
  CONSTRAINT `fk_bundles_workspace_id` FOREIGN KEY (`workspace_id`) REFERENCES `veriq_workspaces` (`business_id`),
  CONSTRAINT `ck_bundles_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Bundles records managed by VeriQ.'

CREATE TABLE `veriq_capacity_pools` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `key` varchar(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT 'Key recorded for this row.',
  `limit` int NOT NULL DEFAULT '0' COMMENT 'Limit recorded for this row.',
  `used` int NOT NULL DEFAULT '0' COMMENT 'Used recorded for this row.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_capacity_pools_key` (`key`),
  CONSTRAINT `ck_capacity_bound` CHECK (((`used` >= 0) and (`used` <= `limit`))),
  CONSTRAINT `ck_capacity_pools_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Capacity pools records managed by VeriQ.'

CREATE TABLE `veriq_case_executions` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `run_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated run.',
  `case_version_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated case version.',
  `published_case_version_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated published case version.',
  `candidate_version_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated candidate version.',
  `source_snapshot_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the source snapshot value.',
  `variant_key` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Variant key recorded for this row.',
  `provenance` json NOT NULL COMMENT 'Provenance recorded for this row.',
  `state` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'State recorded for this row.',
  `outcome` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Outcome recorded for this row.',
  `has_published_case_version_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT
    'Whether the published case version ID value is present.',
  `has_candidate_version_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT
    'Whether the candidate version ID value is present.',
  `has_outcome` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the outcome value is present.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_case_executions_run_id_variant_key` (`run_id`,`variant_key`),
  UNIQUE KEY `unq_case_executions_workspace_id_business_id` (`workspace_id`,`business_id`),
  UNIQUE KEY `unq_case_executions_workspace_id_run_id_business_id` (`workspace_id`,`run_id`,`business_id`),
  UNIQUE KEY `unq_case_executions_business_id` (`business_id`),
  KEY `idx_case_executions_workspace_id_published_case_version_id` (`workspace_id`,`published_case_version_id`),
  KEY `idx_case_executions_workspace_id_source_snapshot_hash` (`workspace_id`,`source_snapshot_hash`),
  CONSTRAINT `fk_case_executions_workspace_id_run_id` FOREIGN KEY (`workspace_id`, `run_id`) REFERENCES `veriq_runs`
    (`workspace_id`, `business_id`),
  CONSTRAINT `fk_case_executions_workspace_id_source_snapshot_hash` FOREIGN KEY (`workspace_id`,
    `source_snapshot_hash`) REFERENCES `veriq_artifacts` (`workspace_id`, `sha256`),
  CONSTRAINT `ck_case_executions_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_case_executions_optional_candidate_version_id` CHECK (((`has_candidate_version_id` in (0,1)) and
    ((`has_candidate_version_id` = 1) or (length(`candidate_version_id`) = 0)))),
  CONSTRAINT `ck_case_executions_optional_outcome` CHECK (((`has_outcome` in (0,1)) and ((`has_outcome` = 1) or
    (length(`outcome`) = 0)))),
  CONSTRAINT `ck_case_executions_optional_published_case_version_id` CHECK (((`has_published_case_version_id` in
    (0,1)) and ((`has_published_case_version_id` = 1) or (length(`published_case_version_id`) = 0)))),
  CONSTRAINT `ck_case_source_identity` CHECK ((`case_version_id` =
    if(`has_published_case_version_id`,`published_case_version_id`,`candidate_version_id`))),
  CONSTRAINT `ck_case_source_kind` CHECK (((`has_published_case_version_id` = 0) <> (`has_candidate_version_id` =
    0)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Case executions records managed by VeriQ.'

CREATE TABLE `veriq_case_published_sources` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `source_row_id` bigint NOT NULL DEFAULT '0' COMMENT
    'Internal identifier of the source row represented by this relation.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `published_case_version_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated published case version.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_case_published_sources_source_row_id` (`source_row_id`),
  KEY `idx_case_published_sources_workspace_id_published_c_68138cb40f19`
    (`workspace_id`,`published_case_version_id`),
  CONSTRAINT `fk_case_published_sources_source_row_id` FOREIGN KEY (`source_row_id`) REFERENCES
    `veriq_case_executions` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_case_published_sources_workspace_id_published_case_version_id` FOREIGN KEY (`workspace_id`,
    `published_case_version_id`) REFERENCES `veriq_resource_versions` (`workspace_id`, `business_id`),
  CONSTRAINT `ck_case_published_sources_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Case published sources records managed by VeriQ.'

CREATE TABLE `veriq_claim_attempts` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `source_row_id` bigint NOT NULL DEFAULT '0' COMMENT
    'Internal identifier of the source row represented by this relation.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `attempt_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated attempt.',
  `runtime_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated runtime.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_claim_attempts_source_row_id` (`source_row_id`),
  KEY `idx_claim_attempts_workspace_id_attempt_id_runtime_id` (`workspace_id`,`attempt_id`,`runtime_id`),
  CONSTRAINT `fk_claim_attempts_source_row_id` FOREIGN KEY (`source_row_id`) REFERENCES `veriq_claim_receipts`
    (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_claim_attempts_workspace_id_attempt_id_runtime_id` FOREIGN KEY (`workspace_id`, `attempt_id`,
    `runtime_id`) REFERENCES `veriq_attempts` (`workspace_id`, `business_id`, `runtime_id`),
  CONSTRAINT `ck_claim_attempts_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Claim attempts records managed by VeriQ.'

CREATE TABLE `veriq_claim_receipts` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `runtime_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated runtime.',
  `client_request_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated client request.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `request_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the request value.',
  `attempt_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated attempt.',
  `has_attempt_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the attempt ID value is present.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_claim_receipts_runtime_id_client_request_id` (`runtime_id`,`client_request_id`),
  KEY `idx_claim_receipts_runtime_id_workspace_id` (`runtime_id`,`workspace_id`),
  KEY `idx_claim_receipts_workspace_id_attempt_id_runtime_id` (`workspace_id`,`attempt_id`,`runtime_id`),
  KEY `idx_claim_receipts_workspace_id_created_at` (`workspace_id`,`created_at`),
  KEY `idx_claim_receipts_runtime_id_attempt_id` (`runtime_id`,`attempt_id`),
  KEY `idx_claim_receipts_runtime_id_has_attempt_id_attempt_id` (`runtime_id`,`has_attempt_id`,`attempt_id`),
  CONSTRAINT `fk_claim_receipts_runtime_id_workspace_id` FOREIGN KEY (`runtime_id`, `workspace_id`) REFERENCES
    `veriq_runtime_bindings` (`runtime_id`, `workspace_id`),
  CONSTRAINT `ck_claim_receipts_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_claim_receipts_optional_attempt_id` CHECK (((`has_attempt_id` in (0,1)) and ((`has_attempt_id` = 1)
    or (length(`attempt_id`) = 0))))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Claim receipts records managed by VeriQ.'

CREATE TABLE `veriq_enrollment_runtimes` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `source_row_id` bigint NOT NULL DEFAULT '0' COMMENT
    'Internal identifier of the source row represented by this relation.',
  `runtime_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated runtime.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_enrollment_runtimes_source_row_id` (`source_row_id`),
  KEY `idx_enrollment_runtimes_runtime_id` (`runtime_id`),
  CONSTRAINT `fk_enrollment_runtimes_runtime_id` FOREIGN KEY (`runtime_id`) REFERENCES `veriq_runtimes`
    (`business_id`),
  CONSTRAINT `fk_enrollment_runtimes_source_row_id` FOREIGN KEY (`source_row_id`) REFERENCES
    `veriq_runtime_enrollments` (`id`) ON DELETE CASCADE,
  CONSTRAINT `ck_enrollment_runtimes_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Enrollment runtimes records managed by VeriQ.'

CREATE TABLE `veriq_execution_plans` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `name` varchar(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL DEFAULT '' COMMENT
    'Name recorded for this row.',
  `revision` int NOT NULL DEFAULT '1' COMMENT 'Revision recorded for this row.',
  `next_sequence` int NOT NULL DEFAULT '0' COMMENT 'Next sequence recorded for this row.',
  `archived` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Archived recorded for this row.',
  `selection` json NOT NULL COMMENT 'Selection recorded for this row.',
  `initiator_user_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated initiator user.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_execution_plans_workspace_id_business_id` (`workspace_id`,`business_id`),
  UNIQUE KEY `unq_execution_plans_business_id` (`business_id`),
  KEY `idx_execution_plans_initiator_user_id` (`initiator_user_id`),
  CONSTRAINT `fk_execution_plans_initiator_user_id` FOREIGN KEY (`initiator_user_id`) REFERENCES `veriq_users`
    (`business_id`),
  CONSTRAINT `fk_execution_plans_workspace_id` FOREIGN KEY (`workspace_id`) REFERENCES `veriq_workspaces`
    (`business_id`),
  CONSTRAINT `ck_execution_plans_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Execution plans records managed by VeriQ.'

CREATE TABLE `veriq_export_bundles` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `source_row_id` bigint NOT NULL DEFAULT '0' COMMENT
    'Internal identifier of the source row represented by this relation.',
  `bundle_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated bundle.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_export_bundles_source_row_id` (`source_row_id`),
  KEY `idx_export_bundles_bundle_id` (`bundle_id`),
  CONSTRAINT `fk_export_bundles_bundle_id` FOREIGN KEY (`bundle_id`) REFERENCES `veriq_bundles` (`business_id`),
  CONSTRAINT `fk_export_bundles_source_row_id` FOREIGN KEY (`source_row_id`) REFERENCES `veriq_bundle_exports`
    (`id`) ON DELETE CASCADE,
  CONSTRAINT `ck_export_bundles_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Export bundles records managed by VeriQ.'

CREATE TABLE `veriq_installation` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `singleton_key` int NOT NULL DEFAULT '1' COMMENT 'Singleton key recorded for this row.',
  `initialized` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Initialized recorded for this row.',
  `setup_secret_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the setup secret value.',
  `file_volume_id` varchar(45) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated file volume.',
  `has_setup_secret_hash` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the setup secret hash value is present.',
  `has_file_volume_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the file volume ID value is present.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_installation_singleton_key` (`singleton_key`),
  CONSTRAINT `ck_installation_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_installation_optional_file_volume_id` CHECK (((`has_file_volume_id` in (0,1)) and
    ((`has_file_volume_id` = 1) or (length(`file_volume_id`) = 0)))),
  CONSTRAINT `ck_installation_optional_setup_secret_hash` CHECK (((`has_setup_secret_hash` in (0,1)) and
    ((`has_setup_secret_hash` = 1) or (length(`setup_secret_hash`) = 0)))),
  CONSTRAINT `ck_installation_singleton_key` CHECK ((`singleton_key` = 1))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Singleton installation settings and durable coordination identity.'

CREATE TABLE `veriq_job_active_attempts` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `source_row_id` bigint NOT NULL DEFAULT '0' COMMENT
    'Internal identifier of the source row represented by this relation.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `active_attempt_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated active attempt.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_job_active_attempts_source_row_id` (`source_row_id`),
  KEY `idx_job_active_attempts_workspace_id_business_id_ac_d256ae1eb211`
    (`workspace_id`,`business_id`,`active_attempt_id`),
  CONSTRAINT `fk_job_active_attempts_source_row_id` FOREIGN KEY (`source_row_id`) REFERENCES `veriq_jobs` (`id`) ON
    DELETE CASCADE,
  CONSTRAINT `fk_job_active_attempts_workspace_id_business_id_activ_b756925010` FOREIGN KEY (`workspace_id`,
    `business_id`, `active_attempt_id`) REFERENCES `veriq_attempts` (`workspace_id`, `job_id`, `business_id`),
  CONSTRAINT `ck_job_active_attempts_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Job active attempts records managed by VeriQ.'

CREATE TABLE `veriq_job_maintenance_receipts` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `source_row_id` bigint NOT NULL DEFAULT '0' COMMENT
    'Internal identifier of the source row represented by this relation.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `maintenance_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated maintenance.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_job_maintenance_receipts_source_row_id` (`source_row_id`),
  KEY `idx_job_maintenance_receipts_workspace_id_maintenance_id` (`workspace_id`,`maintenance_id`),
  CONSTRAINT `fk_job_maintenance_receipts_source_row_id` FOREIGN KEY (`source_row_id`) REFERENCES `veriq_jobs`
    (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_job_maintenance_receipts_workspace_id_maintenance_id` FOREIGN KEY (`workspace_id`,
    `maintenance_id`) REFERENCES `veriq_maintenance_receipts` (`workspace_id`, `business_id`),
  CONSTRAINT `ck_job_maintenance_receipts_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Job maintenance receipts records managed by VeriQ.'

CREATE TABLE `veriq_job_origin_attempts` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `source_row_id` bigint NOT NULL DEFAULT '0' COMMENT
    'Internal identifier of the source row represented by this relation.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `origin_attempt_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated origin attempt.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_job_origin_attempts_source_row_id` (`source_row_id`),
  KEY `idx_job_origin_attempts_workspace_id_origin_attempt_id` (`workspace_id`,`origin_attempt_id`),
  CONSTRAINT `fk_job_origin_attempts_source_row_id` FOREIGN KEY (`source_row_id`) REFERENCES `veriq_jobs` (`id`) ON
    DELETE CASCADE,
  CONSTRAINT `fk_job_origin_attempts_workspace_id_origin_attempt_id` FOREIGN KEY (`workspace_id`,
    `origin_attempt_id`) REFERENCES `veriq_attempts` (`workspace_id`, `business_id`),
  CONSTRAINT `ck_job_origin_attempts_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Job origin attempts records managed by VeriQ.'

CREATE TABLE `veriq_job_request_tokens` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `source_row_id` bigint NOT NULL DEFAULT '0' COMMENT
    'Internal identifier of the source row represented by this relation.',
  `requester_service_token_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated requester service token.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_job_request_tokens_source_row_id` (`source_row_id`),
  KEY `idx_job_request_tokens_requester_service_token_id` (`requester_service_token_id`),
  CONSTRAINT `fk_job_request_tokens_requester_service_token_id` FOREIGN KEY (`requester_service_token_id`)
    REFERENCES `veriq_service_tokens` (`business_id`),
  CONSTRAINT `fk_job_request_tokens_source_row_id` FOREIGN KEY (`source_row_id`) REFERENCES `veriq_jobs` (`id`) ON
    DELETE CASCADE,
  CONSTRAINT `ck_job_request_tokens_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Job request tokens records managed by VeriQ.'

CREATE TABLE `veriq_job_server_compilations` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `source_row_id` bigint NOT NULL DEFAULT '0' COMMENT
    'Internal identifier of the source row represented by this relation.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `server_compilation_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated server compilation.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_job_server_compilations_workspace_id_business_i_be79a37ba643`
    (`workspace_id`,`business_id`,`server_compilation_id`),
  UNIQUE KEY `unq_job_server_compilations_source_row_id` (`source_row_id`),
  CONSTRAINT `fk_job_server_compilations_source_row_id` FOREIGN KEY (`source_row_id`) REFERENCES `veriq_jobs` (`id`)
    ON DELETE CASCADE,
  CONSTRAINT `ck_job_server_compilations_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Job server compilations records managed by VeriQ.'

CREATE TABLE `veriq_job_test_subjects` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `source_row_id` bigint NOT NULL DEFAULT '0' COMMENT
    'Internal identifier of the source row represented by this relation.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `run_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated run.',
  `case_execution_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated case execution.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_job_test_subjects_source_row_id` (`source_row_id`),
  KEY `idx_job_test_subjects_workspace_id_case_execution_id` (`workspace_id`,`case_execution_id`),
  KEY `idx_job_test_subjects_workspace_id_run_id` (`workspace_id`,`run_id`),
  KEY `idx_job_test_subjects_workspace_id_run_id_case_execution_id` (`workspace_id`,`run_id`,`case_execution_id`),
  CONSTRAINT `fk_job_test_subjects_source_row_id` FOREIGN KEY (`source_row_id`) REFERENCES `veriq_jobs` (`id`) ON
    DELETE CASCADE,
  CONSTRAINT `fk_job_test_subjects_workspace_id_case_execution_id` FOREIGN KEY (`workspace_id`, `case_execution_id`)
    REFERENCES `veriq_case_executions` (`workspace_id`, `business_id`),
  CONSTRAINT `fk_job_test_subjects_workspace_id_run_id` FOREIGN KEY (`workspace_id`, `run_id`) REFERENCES
    `veriq_runs` (`workspace_id`, `business_id`),
  CONSTRAINT `fk_job_test_subjects_workspace_id_run_id_case_execution_id` FOREIGN KEY (`workspace_id`, `run_id`,
    `case_execution_id`) REFERENCES `veriq_case_executions` (`workspace_id`, `run_id`, `business_id`),
  CONSTRAINT `ck_job_test_subjects_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Job test subjects records managed by VeriQ.'

CREATE TABLE `veriq_job_validation_keys` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `source_row_id` bigint NOT NULL DEFAULT '0' COMMENT
    'Internal identifier of the source row represented by this relation.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `validation_key` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Validation key recorded for this row.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_job_validation_keys_workspace_id_validation_key` (`workspace_id`,`validation_key`),
  UNIQUE KEY `unq_job_validation_keys_source_row_id` (`source_row_id`),
  CONSTRAINT `fk_job_validation_keys_source_row_id` FOREIGN KEY (`source_row_id`) REFERENCES `veriq_jobs` (`id`) ON
    DELETE CASCADE,
  CONSTRAINT `ck_job_validation_keys_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Job validation keys records managed by VeriQ.'

CREATE TABLE `veriq_jobs` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `kind` varchar(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Kind recorded for this row.',
  `subject_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated subject.',
  `state` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'State recorded for this row.',
  `snapshot_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the snapshot value.',
  `manifest_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the manifest value.',
  `validation_key` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Validation key recorded for this row.',
  `required_capabilities` json NOT NULL COMMENT 'Required capabilities recorded for this row.',
  `active_attempt_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated active attempt.',
  `initiator_user_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated initiator user.',
  `run_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated run.',
  `case_execution_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated case execution.',
  `requested_runtime_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated requested runtime.',
  `requested_location` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Requested location recorded for this row.',
  `requester_service_token_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated requester service token.',
  `origin_attempt_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated origin attempt.',
  `maintenance_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated maintenance.',
  `outcome` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Outcome recorded for this row.',
  `wait_reason` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Wait reason recorded for this row.',
  `max_retries` int NOT NULL DEFAULT '0' COMMENT 'Max retries recorded for this row.',
  `fence` bigint NOT NULL DEFAULT '0' COMMENT 'Fence recorded for this row.',
  `server_compilation_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated server compilation.',
  `server_compile_expires_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT
    'UTC time of the server compile expires event.',
  `server_compile_result` json DEFAULT NULL COMMENT 'Server compile result recorded for this row.',
  `server_compile_preferred_node` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Server compile preferred node recorded for this row.',
  `server_compile_preferred_until` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT
    'Server compile preferred until recorded for this row.',
  `has_validation_key` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the validation key value is present.',
  `has_active_attempt_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the active attempt ID value is present.',
  `has_server_compilation_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT
    'Whether the server compilation ID value is present.',
  `has_server_compile_expires_at` tinyint(1) NOT NULL DEFAULT '0' COMMENT
    'Whether the server compile expires at value is present.',
  `has_server_compile_preferred_node` tinyint(1) NOT NULL DEFAULT '0' COMMENT
    'Whether the server compile preferred node value is present.',
  `has_server_compile_preferred_until` tinyint(1) NOT NULL DEFAULT '0' COMMENT
    'Whether the server compile preferred until value is present.',
  `has_run_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the run ID value is present.',
  `has_case_execution_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the case execution ID value is present.',
  `has_requested_runtime_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT
    'Whether the requested runtime ID value is present.',
  `has_requested_location` tinyint(1) NOT NULL DEFAULT '0' COMMENT
    'Whether the requested location value is present.',
  `has_requester_service_token_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT
    'Whether the requester service token ID value is present.',
  `has_origin_attempt_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the origin attempt ID value is present.',
  `has_maintenance_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the maintenance ID value is present.',
  `has_outcome` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the outcome value is present.',
  `has_wait_reason` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the wait reason value is present.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_jobs_workspace_id_business_id` (`workspace_id`,`business_id`),
  UNIQUE KEY `unq_jobs_business_id` (`business_id`),
  KEY `idx_jobs_initiator_user_id` (`initiator_user_id`),
  KEY `idx_jobs_workspace_id_manifest_hash` (`workspace_id`,`manifest_hash`),
  KEY `idx_jobs_workspace_id_snapshot_hash` (`workspace_id`,`snapshot_hash`),
  KEY `idx_jobs_state` (`state`),
  KEY `idx_jobs_workspace_id_state_created_at_business_id` (`workspace_id`,`state`,`created_at`,`business_id`),
  KEY `idx_jobs_workspace_id_business_id_active_attempt_id` (`workspace_id`,`business_id`,`active_attempt_id`),
  KEY `idx_jobs_workspace_id_case_execution_id` (`workspace_id`,`case_execution_id`),
  KEY `idx_jobs_workspace_id_maintenance_id` (`workspace_id`,`maintenance_id`),
  KEY `idx_jobs_workspace_id_origin_attempt_id` (`workspace_id`,`origin_attempt_id`),
  KEY `idx_jobs_workspace_id_run_id_case_execution_id` (`workspace_id`,`run_id`,`case_execution_id`),
  KEY `idx_jobs_requester_service_token_id` (`requester_service_token_id`),
  KEY `idx_jobs_kind_state_created_at_business_id` (`kind`,`state`,`created_at`,`business_id`),
  KEY `idx_jobs_state_server_compile_expires_at_workspace_id` (`state`,`server_compile_expires_at`,`workspace_id`),
  KEY `idx_jobs_state_has_server_compile_expires_at_server_1d0d1bcffd9b`
    (`state`,`has_server_compile_expires_at`,`server_compile_expires_at`,`workspace_id`),
  KEY `idx_jobs_workspace_id_business_id_server_compilation_id`
    (`workspace_id`,`business_id`,`server_compilation_id`),
  KEY `idx_jobs_workspace_id_validation_key` (`workspace_id`,`validation_key`),
  CONSTRAINT `fk_jobs_initiator_user_id` FOREIGN KEY (`initiator_user_id`) REFERENCES `veriq_users` (`business_id`),
  CONSTRAINT `fk_jobs_workspace_id` FOREIGN KEY (`workspace_id`) REFERENCES `veriq_workspaces` (`business_id`),
  CONSTRAINT `fk_jobs_workspace_id_manifest_hash` FOREIGN KEY (`workspace_id`, `manifest_hash`) REFERENCES
    `veriq_artifacts` (`workspace_id`, `sha256`),
  CONSTRAINT `fk_jobs_workspace_id_snapshot_hash` FOREIGN KEY (`workspace_id`, `snapshot_hash`) REFERENCES
    `veriq_artifacts` (`workspace_id`, `sha256`),
  CONSTRAINT `ck_job_case_subject` CHECK (((`kind` <> _ascii'TEST') or (`subject_id` = `case_execution_id`))),
  CONSTRAINT `ck_job_cleanup_subject` CHECK (((`kind` <> _ascii'CLEANUP') or ((`has_maintenance_id` = 1) and
    (`subject_id` = `maintenance_id`) and (`has_origin_attempt_id` = 1)))),
  CONSTRAINT `ck_job_kind` CHECK ((`kind` in (_ascii'TEST',_ascii'VALIDATE',_ascii'CLEANUP'))),
  CONSTRAINT `ck_job_retry_bound` CHECK (((`max_retries` >= 0) and (`max_retries` <= 1))),
  CONSTRAINT `ck_job_server_compile_lease` CHECK (((`has_server_compile_expires_at` = 0) or
    ((`has_server_compilation_id` = 1) and (`state` = _ascii'RUNNING')))),
  CONSTRAINT `ck_job_server_compile_origin` CHECK (((`has_server_compilation_id` = 0) or ((`kind` =
    _ascii'VALIDATE') and (`has_active_attempt_id` = 0)))),
  CONSTRAINT `ck_job_subject` CHECK ((((`kind` = _ascii'TEST') and (`has_run_id` = 1) and (`has_case_execution_id` =
    1)) or ((`kind` <> _ascii'TEST') and (`has_run_id` = 0) and (`has_case_execution_id` = 0)))),
  CONSTRAINT `ck_jobs_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_jobs_optional_active_attempt_id` CHECK (((`has_active_attempt_id` in (0,1)) and
    ((`has_active_attempt_id` = 1) or (length(`active_attempt_id`) = 0)))),
  CONSTRAINT `ck_jobs_optional_case_execution_id` CHECK (((`has_case_execution_id` in (0,1)) and
    ((`has_case_execution_id` = 1) or (length(`case_execution_id`) = 0)))),
  CONSTRAINT `ck_jobs_optional_maintenance_id` CHECK (((`has_maintenance_id` in (0,1)) and ((`has_maintenance_id` =
    1) or (length(`maintenance_id`) = 0)))),
  CONSTRAINT `ck_jobs_optional_origin_attempt_id` CHECK (((`has_origin_attempt_id` in (0,1)) and
    ((`has_origin_attempt_id` = 1) or (length(`origin_attempt_id`) = 0)))),
  CONSTRAINT `ck_jobs_optional_outcome` CHECK (((`has_outcome` in (0,1)) and ((`has_outcome` = 1) or
    (length(`outcome`) = 0)))),
  CONSTRAINT `ck_jobs_optional_requested_location` CHECK (((`has_requested_location` in (0,1)) and
    ((`has_requested_location` = 1) or (length(`requested_location`) = 0)))),
  CONSTRAINT `ck_jobs_optional_requested_runtime_id` CHECK (((`has_requested_runtime_id` in (0,1)) and
    ((`has_requested_runtime_id` = 1) or (length(`requested_runtime_id`) = 0)))),
  CONSTRAINT `ck_jobs_optional_requester_service_token_id` CHECK (((`has_requester_service_token_id` in (0,1)) and
    ((`has_requester_service_token_id` = 1) or (length(`requester_service_token_id`) = 0)))),
  CONSTRAINT `ck_jobs_optional_run_id` CHECK (((`has_run_id` in (0,1)) and ((`has_run_id` = 1) or (length(`run_id`)
    = 0)))),
  CONSTRAINT `ck_jobs_optional_server_compilation_id` CHECK (((`has_server_compilation_id` in (0,1)) and
    ((`has_server_compilation_id` = 1) or (length(`server_compilation_id`) = 0)))),
  CONSTRAINT `ck_jobs_optional_server_compile_expires_at` CHECK (((`has_server_compile_expires_at` in (0,1)) and
    ((`has_server_compile_expires_at` = 1) or (`server_compile_expires_at` =
    _utf8mb4'1970-01-01 00:00:00.000000')))),
  CONSTRAINT `ck_jobs_optional_server_compile_preferred_node` CHECK (((`has_server_compile_preferred_node` in (0,1))
    and ((`has_server_compile_preferred_node` = 1) or (length(`server_compile_preferred_node`) = 0)))),
  CONSTRAINT `ck_jobs_optional_server_compile_preferred_until` CHECK (((`has_server_compile_preferred_until` in
    (0,1)) and ((`has_server_compile_preferred_until` = 1) or (`server_compile_preferred_until` =
    _utf8mb4'1970-01-01 00:00:00.000000')))),
  CONSTRAINT `ck_jobs_optional_validation_key` CHECK (((`has_validation_key` in (0,1)) and ((`has_validation_key` =
    1) or (length(`validation_key`) = 0)))),
  CONSTRAINT `ck_jobs_optional_wait_reason` CHECK (((`has_wait_reason` in (0,1)) and ((`has_wait_reason` = 1) or
    (length(`wait_reason`) = 0))))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Queued and completed execution, validation and maintenance jobs.'

CREATE TABLE `veriq_maintenance_receipts` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `idempotency_key` varchar(200) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Idempotency key recorded for this row.',
  `request_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the request value.',
  `receipt` json NOT NULL COMMENT 'Receipt recorded for this row.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_maintenance_receipts_workspace_id_business_id` (`workspace_id`,`business_id`),
  UNIQUE KEY `unq_maintenance_receipts_workspace_id_idempotency_key` (`workspace_id`,`idempotency_key`),
  CONSTRAINT `fk_maintenance_receipts_workspace_id` FOREIGN KEY (`workspace_id`) REFERENCES `veriq_workspaces`
    (`business_id`),
  CONSTRAINT `ck_maintenance_receipts_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Maintenance receipts records managed by VeriQ.'

CREATE TABLE `veriq_mcp_operations` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `employee_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated employee.',
  `grant_key` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Grant key recorded for this row.',
  `tool_name` varchar(200) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Tool name recorded for this row.',
  `operation_name` varchar(200) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Operation name recorded for this row.',
  `contract_version` int NOT NULL DEFAULT '0' COMMENT 'Contract version recorded for this row.',
  `client_request_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated client request.',
  `input_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the input value.',
  `payload_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the payload value.',
  `payload` json NOT NULL COMMENT 'Payload recorded for this row.',
  `status` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Status recorded for this row.',
  `expires_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT 'UTC time of the expires event.',
  `decided_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT 'UTC time of the decided event.',
  `applied_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT 'UTC time of the applied event.',
  `receipt` json DEFAULT NULL COMMENT 'Receipt recorded for this row.',
  `has_decided_at` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the decided at value is present.',
  `has_applied_at` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the applied at value is present.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_mcp_operations_workspace_id_employee_id_grant_k_0b6f99868ae8`
    (`workspace_id`,`employee_id`,`grant_key`,`tool_name`,`client_request_id`),
  UNIQUE KEY `unq_mcp_operations_business_id` (`business_id`),
  KEY `idx_mcp_operations_employee_id` (`employee_id`),
  CONSTRAINT `fk_mcp_operations_employee_id` FOREIGN KEY (`employee_id`) REFERENCES `veriq_users` (`business_id`),
  CONSTRAINT `fk_mcp_operations_workspace_id` FOREIGN KEY (`workspace_id`) REFERENCES `veriq_workspaces`
    (`business_id`),
  CONSTRAINT `ck_mcp_operation_status` CHECK ((`status` in
    (_ascii'PENDING_APPROVAL',_ascii'APPROVED',_ascii'APPLIED',_ascii'REJECTED',_ascii'EXPIRED',_ascii'STALE'))),
  CONSTRAINT `ck_mcp_operations_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_mcp_operations_optional_applied_at` CHECK (((`has_applied_at` in (0,1)) and ((`has_applied_at` = 1)
    or (`applied_at` = _utf8mb4'1970-01-01 00:00:00.000000')))),
  CONSTRAINT `ck_mcp_operations_optional_decided_at` CHECK (((`has_decided_at` in (0,1)) and ((`has_decided_at` = 1)
    or (`decided_at` = _utf8mb4'1970-01-01 00:00:00.000000'))))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='MCP operations records managed by VeriQ.'

CREATE TABLE `veriq_notification_deliveries` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `source_row_id` bigint NOT NULL DEFAULT '0' COMMENT
    'Internal identifier of the source row represented by this relation.',
  `user_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated user.',
  `sequence` bigint NOT NULL DEFAULT '0' COMMENT 'Sequence recorded for this row.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_notification_deliveries_user_id_sequence` (`user_id`,`sequence`),
  UNIQUE KEY `unq_notification_deliveries_source_row_id` (`source_row_id`),
  CONSTRAINT `fk_notification_deliveries_source_row_id` FOREIGN KEY (`source_row_id`) REFERENCES
    `veriq_notifications` (`id`) ON DELETE CASCADE,
  CONSTRAINT `ck_notification_deliveries_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Notification deliveries records managed by VeriQ.'

CREATE TABLE `veriq_notification_events` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `kind` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Kind recorded for this row.',
  `subject_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated subject.',
  `occurred_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT 'UTC time of the occurred event.',
  `payload` json NOT NULL COMMENT 'Payload recorded for this row.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_notification_events_workspace_id_kind_subject_id` (`workspace_id`,`kind`,`subject_id`),
  UNIQUE KEY `unq_notification_events_business_id` (`business_id`),
  CONSTRAINT `fk_notification_events_workspace_id` FOREIGN KEY (`workspace_id`) REFERENCES `veriq_workspaces`
    (`business_id`),
  CONSTRAINT `ck_notification_event_kind` CHECK ((`kind` in
    (_ascii'WORKSPACE_INVITED',_ascii'AGENT_REPLY',_ascii'RUN_STARTED',_ascii'RUN_FINISHED'))),
  CONSTRAINT `ck_notification_events_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Notification events records managed by VeriQ.'

CREATE TABLE `veriq_notification_inbox_states` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `user_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated user.',
  `revision` bigint NOT NULL DEFAULT '0' COMMENT 'Revision recorded for this row.',
  `sequence` bigint NOT NULL DEFAULT '0' COMMENT 'Sequence recorded for this row.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_notification_inbox_states_user_id` (`user_id`),
  CONSTRAINT `fk_notification_inbox_states_user_id` FOREIGN KEY (`user_id`) REFERENCES `veriq_users`
    (`business_id`),
  CONSTRAINT `ck_notification_inbox_states_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Notification inbox states records managed by VeriQ.'

CREATE TABLE `veriq_notification_reads` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `source_row_id` bigint NOT NULL DEFAULT '0' COMMENT
    'Internal identifier of the source row represented by this relation.',
  `read_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT 'UTC time of the read event.',
  `user_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated user.',
  `sequence` bigint NOT NULL DEFAULT '0' COMMENT 'Sequence recorded for this row.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_notification_reads_source_row_id` (`source_row_id`),
  CONSTRAINT `fk_notification_reads_source_row_id` FOREIGN KEY (`source_row_id`) REFERENCES
    `veriq_notification_deliveries` (`source_row_id`) ON DELETE CASCADE,
  CONSTRAINT `fk_notification_reads_source_row_id_e96c20752f` FOREIGN KEY (`source_row_id`) REFERENCES
    `veriq_notifications` (`id`) ON DELETE CASCADE,
  CONSTRAINT `ck_notification_reads_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Notification reads records managed by VeriQ.'

CREATE TABLE `veriq_notifications` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `event_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated event.',
  `user_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated user.',
  `sequence` bigint NOT NULL DEFAULT '0' COMMENT 'Sequence recorded for this row.',
  `deliver_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT 'UTC time of the deliver event.',
  `read_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT 'UTC time of the read event.',
  `suppressed_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT
    'UTC time of the suppressed event.',
  `has_sequence` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the sequence value is present.',
  `has_read_at` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the read at value is present.',
  `has_suppressed_at` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the suppressed at value is present.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_notifications_event_id_user_id` (`event_id`,`user_id`),
  UNIQUE KEY `unq_notifications_business_id` (`business_id`),
  KEY `idx_notifications_sequence_suppressed_at_deliver_at_business_id`
    (`sequence`,`suppressed_at`,`deliver_at`,`business_id`),
  KEY `idx_notifications_has_sequence_has_suppressed_at_de_3a984ece7339`
    (`has_sequence`,`has_suppressed_at`,`deliver_at`,`business_id`),
  KEY `idx_notifications_user_id` (`user_id`),
  KEY `idx_notifications_user_id_has_sequence_sequence` (`user_id`,`has_sequence`,`sequence`),
  KEY `idx_notifications_user_id_sequence` (`user_id`,`sequence`),
  CONSTRAINT `fk_notifications_event_id` FOREIGN KEY (`event_id`) REFERENCES `veriq_notification_events`
    (`business_id`),
  CONSTRAINT `fk_notifications_user_id` FOREIGN KEY (`user_id`) REFERENCES `veriq_users` (`business_id`),
  CONSTRAINT `ck_notification_delivery` CHECK ((((`has_sequence` = 0) or (`has_suppressed_at` = 0)) and
    ((`has_read_at` = 0) or (`has_sequence` = 1)))),
  CONSTRAINT `ck_notifications_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_notifications_optional_read_at` CHECK (((`has_read_at` in (0,1)) and ((`has_read_at` = 1) or
    (`read_at` = _utf8mb4'1970-01-01 00:00:00.000000')))),
  CONSTRAINT `ck_notifications_optional_sequence` CHECK (((`has_sequence` in (0,1)) and ((`has_sequence` = 1) or
    (`sequence` = 0)))),
  CONSTRAINT `ck_notifications_optional_suppressed_at` CHECK (((`has_suppressed_at` in (0,1)) and
    ((`has_suppressed_at` = 1) or (`suppressed_at` = _utf8mb4'1970-01-01 00:00:00.000000'))))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Notifications records managed by VeriQ.'

CREATE TABLE `veriq_oauth_grants` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `key` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT 'Key recorded for this row.',
  `user_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated user.',
  `session_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated session.',
  `authenticated_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT
    'UTC time of the authenticated event.',
  `expires_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT 'UTC time of the expires event.',
  `revoked` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Revoked recorded for this row.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_oauth_grants_session_id` (`session_id`),
  UNIQUE KEY `unq_oauth_grants_key` (`key`),
  KEY `idx_oauth_grants_user_id` (`user_id`),
  CONSTRAINT `fk_oauth_grants_user_id` FOREIGN KEY (`user_id`) REFERENCES `veriq_users` (`business_id`),
  CONSTRAINT `ck_oauth_grants_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='OAuth grants records managed by VeriQ.'

CREATE TABLE `veriq_offline_attempts` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `import_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated import.',
  `case_execution_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated case execution.',
  `local_attempt_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated local attempt.',
  `attempt_no` int NOT NULL DEFAULT '0' COMMENT 'Attempt no recorded for this row.',
  `outcome` varchar(45) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL DEFAULT '' COMMENT
    'Outcome recorded for this row.',
  `facts` json NOT NULL COMMENT 'Facts recorded for this row.',
  `document` json NOT NULL COMMENT 'Document recorded for this row.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_offline_attempts_workspace_id_business_id` (`workspace_id`,`business_id`),
  UNIQUE KEY `unq_offline_attempts_case_execution_id_attempt_no` (`case_execution_id`,`attempt_no`),
  UNIQUE KEY `unq_offline_attempts_business_id` (`business_id`),
  KEY `idx_offline_attempts_workspace_id_import_id` (`workspace_id`,`import_id`),
  CONSTRAINT `fk_offline_attempts_case_execution_id` FOREIGN KEY (`case_execution_id`) REFERENCES
    `veriq_case_executions` (`business_id`),
  CONSTRAINT `fk_offline_attempts_workspace_id_import_id` FOREIGN KEY (`workspace_id`, `import_id`) REFERENCES
    `veriq_offline_imports` (`workspace_id`, `business_id`),
  CONSTRAINT `ck_offline_attempts_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Offline attempts records managed by VeriQ.'

CREATE TABLE `veriq_offline_import_keys` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `key` varchar(200) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT 'Key recorded for this row.',
  `import_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated import.',
  `actor_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated actor.',
  `request_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the request value.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_offline_import_keys_workspace_id_key` (`workspace_id`,`key`),
  KEY `idx_offline_import_keys_workspace_id_import_id` (`workspace_id`,`import_id`),
  CONSTRAINT `fk_offline_import_keys_workspace_id_import_id` FOREIGN KEY (`workspace_id`, `import_id`) REFERENCES
    `veriq_offline_imports` (`workspace_id`, `business_id`),
  CONSTRAINT `ck_offline_import_keys_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Offline import keys records managed by VeriQ.'

CREATE TABLE `veriq_offline_import_uploads` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `bundle_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated bundle.',
  `local_run_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated local run.',
  `local_attempt_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated local attempt.',
  `actor_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated actor.',
  `path` varchar(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Path recorded for this row.',
  `sha256` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'SHA-256 recorded for this row.',
  `size_bytes` int NOT NULL DEFAULT '0' COMMENT 'Size size in bytes.',
  `kind` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL DEFAULT '' COMMENT
    'Kind recorded for this row.',
  `sensitivity` varchar(45) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL DEFAULT '' COMMENT
    'Sensitivity recorded for this row.',
  `content` longblob NOT NULL DEFAULT (X'') COMMENT 'Content recorded for this row.',
  `state` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL DEFAULT '' COMMENT
    'State recorded for this row.',
  `storage_incarnation` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Storage incarnation recorded for this row.',
  `expires_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT 'UTC time of the expires event.',
  `expired_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT 'UTC time of the expired event.',
  `has_content` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the content value is present.',
  `has_storage_incarnation` tinyint(1) NOT NULL DEFAULT '0' COMMENT
    'Whether the storage incarnation value is present.',
  `has_expired_at` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the expired at value is present.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_offline_import_uploads_workspace_id_business_id` (`workspace_id`,`business_id`),
  UNIQUE KEY `unq_offline_import_uploads_workspace_id_bundle_id_l_4a09ec355f00`
    (`workspace_id`,`bundle_id`,`local_run_id`,`local_attempt_id`,`path`),
  UNIQUE KEY `unq_offline_import_uploads_business_id` (`business_id`),
  KEY `idx_offline_import_uploads_bundle_id` (`bundle_id`),
  KEY `idx_offline_import_uploads_actor_id` (`actor_id`),
  CONSTRAINT `fk_offline_import_uploads_actor_id` FOREIGN KEY (`actor_id`) REFERENCES `veriq_users` (`business_id`),
  CONSTRAINT `fk_offline_import_uploads_bundle_id` FOREIGN KEY (`bundle_id`) REFERENCES `veriq_bundles`
    (`business_id`),
  CONSTRAINT `fk_offline_import_uploads_workspace_id` FOREIGN KEY (`workspace_id`) REFERENCES `veriq_workspaces`
    (`business_id`),
  CONSTRAINT `ck_offline_import_uploads_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_offline_import_uploads_optional_content` CHECK (((`has_content` in (0,1)) and ((`has_content` = 1)
    or (length(`content`) = 0)))),
  CONSTRAINT `ck_offline_import_uploads_optional_expired_at` CHECK (((`has_expired_at` in (0,1)) and
    ((`has_expired_at` = 1) or (`expired_at` = _utf8mb4'1970-01-01 00:00:00.000000')))),
  CONSTRAINT `ck_offline_import_uploads_optional_storage_incarnation` CHECK (((`has_storage_incarnation` in (0,1))
    and ((`has_storage_incarnation` = 1) or (length(`storage_incarnation`) = 0))))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Offline import uploads records managed by VeriQ.'

CREATE TABLE `veriq_offline_imports` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `bundle_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated bundle.',
  `local_run_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated local run.',
  `actor_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated actor.',
  `run_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated run.',
  `request_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the request value.',
  `declared` json NOT NULL COMMENT 'Declared recorded for this row.',
  `verified` json NOT NULL COMMENT 'Verified recorded for this row.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_offline_imports_workspace_id_bundle_id_local_run_id` (`workspace_id`,`bundle_id`,`local_run_id`),
  UNIQUE KEY `unq_offline_imports_workspace_id_business_id` (`workspace_id`,`business_id`),
  UNIQUE KEY `unq_offline_imports_business_id` (`business_id`),
  KEY `idx_offline_imports_bundle_id` (`bundle_id`),
  KEY `idx_offline_imports_actor_id` (`actor_id`),
  KEY `idx_offline_imports_run_id` (`run_id`),
  CONSTRAINT `fk_offline_imports_actor_id` FOREIGN KEY (`actor_id`) REFERENCES `veriq_users` (`business_id`),
  CONSTRAINT `fk_offline_imports_bundle_id` FOREIGN KEY (`bundle_id`) REFERENCES `veriq_bundles` (`business_id`),
  CONSTRAINT `fk_offline_imports_run_id` FOREIGN KEY (`run_id`) REFERENCES `veriq_runs` (`business_id`),
  CONSTRAINT `fk_offline_imports_workspace_id` FOREIGN KEY (`workspace_id`) REFERENCES `veriq_workspaces`
    (`business_id`),
  CONSTRAINT `ck_offline_imports_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Offline imports records managed by VeriQ.'

CREATE TABLE `veriq_publication_attempt_uploads` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `source_row_id` bigint NOT NULL DEFAULT '0' COMMENT
    'Internal identifier of the source row represented by this relation.',
  `upload_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated upload.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_publication_attempt_uploads_source_row_id` (`source_row_id`),
  KEY `idx_publication_attempt_uploads_upload_id` (`upload_id`),
  CONSTRAINT `fk_publication_attempt_uploads_source_row_id` FOREIGN KEY (`source_row_id`) REFERENCES
    `veriq_artifact_publications` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_publication_attempt_uploads_upload_id` FOREIGN KEY (`upload_id`) REFERENCES `veriq_attempt_uploads`
    (`business_id`),
  CONSTRAINT `ck_publication_attempt_uploads_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Publication attempt uploads records managed by VeriQ.'

CREATE TABLE `veriq_publication_offline_uploads` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `source_row_id` bigint NOT NULL DEFAULT '0' COMMENT
    'Internal identifier of the source row represented by this relation.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `offline_upload_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated offline upload.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_publication_offline_uploads_source_row_id` (`source_row_id`),
  KEY `idx_publication_offline_uploads_workspace_id_offline_upload_id` (`workspace_id`,`offline_upload_id`),
  CONSTRAINT `fk_publication_offline_uploads_source_row_id` FOREIGN KEY (`source_row_id`) REFERENCES
    `veriq_artifact_publications` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_publication_offline_uploads_workspace_id_offline_upload_id` FOREIGN KEY (`workspace_id`,
    `offline_upload_id`) REFERENCES `veriq_offline_import_uploads` (`workspace_id`, `business_id`),
  CONSTRAINT `ck_publication_offline_uploads_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Publication offline uploads records managed by VeriQ.'

CREATE TABLE `veriq_resource_dependencies` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `version_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated version.',
  `dependency_version_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated dependency version.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_resource_dependencies_workspace_id_version_id_d_c454a7dbfbdf`
    (`workspace_id`,`version_id`,`dependency_version_id`),
  KEY `idx_resource_dependencies_workspace_id_dependency_version_id` (`workspace_id`,`dependency_version_id`),
  CONSTRAINT `fk_resource_dependencies_workspace_id_dependency_version_id` FOREIGN KEY (`workspace_id`,
    `dependency_version_id`) REFERENCES `veriq_resource_versions` (`workspace_id`, `business_id`),
  CONSTRAINT `fk_resource_dependencies_workspace_id_version_id` FOREIGN KEY (`workspace_id`, `version_id`)
    REFERENCES `veriq_resource_versions` (`workspace_id`, `business_id`),
  CONSTRAINT `ck_resource_dependencies_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Resource dependencies records managed by VeriQ.'

CREATE TABLE `veriq_resource_drafts` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `resource_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated resource.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `revision` bigint NOT NULL DEFAULT '0' COMMENT 'Revision recorded for this row.',
  `document_json` json NOT NULL COMMENT 'JSON document for document.',
  `last_editor_user_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated last editor user.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_resource_drafts_resource_id` (`resource_id`),
  KEY `idx_resource_drafts_last_editor_user_id` (`last_editor_user_id`),
  KEY `idx_resource_drafts_workspace_id_resource_id` (`workspace_id`,`resource_id`),
  CONSTRAINT `fk_resource_drafts_last_editor_user_id` FOREIGN KEY (`last_editor_user_id`) REFERENCES `veriq_users`
    (`business_id`),
  CONSTRAINT `fk_resource_drafts_workspace_id_resource_id` FOREIGN KEY (`workspace_id`, `resource_id`) REFERENCES
    `veriq_resources` (`workspace_id`, `business_id`),
  CONSTRAINT `ck_resource_drafts_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Resource drafts records managed by VeriQ.'

CREATE TABLE `veriq_resource_leases` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `attempt_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated attempt.',
  `pool_key` varchar(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Pool key recorded for this row.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `state` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'State recorded for this row.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_resource_leases_attempt_id_pool_key` (`attempt_id`,`pool_key`),
  KEY `idx_resource_leases_pool_key` (`pool_key`),
  KEY `idx_resource_leases_workspace_id_attempt_id` (`workspace_id`,`attempt_id`),
  CONSTRAINT `fk_resource_leases_pool_key` FOREIGN KEY (`pool_key`) REFERENCES `veriq_capacity_pools` (`key`),
  CONSTRAINT `fk_resource_leases_workspace_id_attempt_id` FOREIGN KEY (`workspace_id`, `attempt_id`) REFERENCES
    `veriq_attempts` (`workspace_id`, `business_id`),
  CONSTRAINT `ck_resource_leases_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Resource leases records managed by VeriQ.'

CREATE TABLE `veriq_resource_versions` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `resource_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated resource.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `kind` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Kind recorded for this row.',
  `version_no` int NOT NULL DEFAULT '0' COMMENT 'Version no recorded for this row.',
  `draft_revision` bigint NOT NULL DEFAULT '0' COMMENT 'Draft revision recorded for this row.',
  `document_json` json NOT NULL COMMENT 'JSON document for document.',
  `sha256` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'SHA-256 recorded for this row.',
  `source_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the source value.',
  `engine_version` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Engine version recorded for this row.',
  `receipt_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated receipt.',
  `published_by` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Published by recorded for this row.',
  `published_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT
    'UTC time of the published event.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_resource_versions_resource_id_draft_revision` (`resource_id`,`draft_revision`),
  UNIQUE KEY `unq_resource_versions_resource_id_version_no` (`resource_id`,`version_no`),
  UNIQUE KEY `unq_resource_versions_workspace_id_business_id` (`workspace_id`,`business_id`),
  UNIQUE KEY `unq_resource_versions_business_id` (`business_id`),
  KEY `idx_resource_versions_published_by` (`published_by`),
  KEY `idx_resource_versions_workspace_id_resource_id` (`workspace_id`,`resource_id`),
  CONSTRAINT `fk_resource_versions_published_by` FOREIGN KEY (`published_by`) REFERENCES `veriq_users`
    (`business_id`),
  CONSTRAINT `fk_resource_versions_workspace_id_resource_id` FOREIGN KEY (`workspace_id`, `resource_id`) REFERENCES
    `veriq_resources` (`workspace_id`, `business_id`),
  CONSTRAINT `ck_resource_versions_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Resource versions records managed by VeriQ.'

CREATE TABLE `veriq_resources` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `kind` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Kind recorded for this row.',
  `key` varchar(200) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT 'Key recorded for this row.',
  `name` varchar(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL DEFAULT '' COMMENT
    'Name recorded for this row.',
  `status` varchar(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Status recorded for this row.',
  `latest_version_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated latest version.',
  `creation_request_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the creation request value.',
  `has_latest_version_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the latest version ID value is present.',
  `has_creation_request_hash` tinyint(1) NOT NULL DEFAULT '0' COMMENT
    'Whether the creation request hash value is present.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_resources_workspace_id_business_id` (`workspace_id`,`business_id`),
  UNIQUE KEY `unq_resources_workspace_id_kind_key` (`workspace_id`,`kind`,`key`),
  UNIQUE KEY `unq_resources_business_id` (`business_id`),
  CONSTRAINT `fk_resources_workspace_id` FOREIGN KEY (`workspace_id`) REFERENCES `veriq_workspaces` (`business_id`),
  CONSTRAINT `ck_resources_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_resources_optional_creation_request_hash` CHECK (((`has_creation_request_hash` in (0,1)) and
    ((`has_creation_request_hash` = 1) or (length(`creation_request_hash`) = 0)))),
  CONSTRAINT `ck_resources_optional_latest_version_id` CHECK (((`has_latest_version_id` in (0,1)) and
    ((`has_latest_version_id` = 1) or (length(`latest_version_id`) = 0))))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Resources records managed by VeriQ.'

CREATE TABLE `veriq_run_plans` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `source_row_id` bigint NOT NULL DEFAULT '0' COMMENT
    'Internal identifier of the source row represented by this relation.',
  `plan_revision` int NOT NULL DEFAULT '0' COMMENT 'Plan revision recorded for this row.',
  `plan_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated plan.',
  `plan_sequence` int NOT NULL DEFAULT '0' COMMENT 'Plan sequence recorded for this row.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_run_plans_plan_id_plan_sequence` (`plan_id`,`plan_sequence`),
  UNIQUE KEY `unq_run_plans_source_row_id` (`source_row_id`),
  KEY `idx_run_plans_workspace_id_plan_id` (`workspace_id`,`plan_id`),
  CONSTRAINT `fk_run_plans_source_row_id` FOREIGN KEY (`source_row_id`) REFERENCES `veriq_runs` (`id`) ON DELETE
    CASCADE,
  CONSTRAINT `fk_run_plans_workspace_id_plan_id` FOREIGN KEY (`workspace_id`, `plan_id`) REFERENCES
    `veriq_execution_plans` (`workspace_id`, `business_id`),
  CONSTRAINT `ck_run_plans_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Run plans records managed by VeriQ.'

CREATE TABLE `veriq_run_request_tokens` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `source_row_id` bigint NOT NULL DEFAULT '0' COMMENT
    'Internal identifier of the source row represented by this relation.',
  `requester_service_token_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated requester service token.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_run_request_tokens_source_row_id` (`source_row_id`),
  KEY `idx_run_request_tokens_requester_service_token_id` (`requester_service_token_id`),
  CONSTRAINT `fk_run_request_tokens_requester_service_token_id` FOREIGN KEY (`requester_service_token_id`)
    REFERENCES `veriq_service_tokens` (`business_id`),
  CONSTRAINT `fk_run_request_tokens_source_row_id` FOREIGN KEY (`source_row_id`) REFERENCES `veriq_runs` (`id`) ON
    DELETE CASCADE,
  CONSTRAINT `ck_run_request_tokens_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Run request tokens records managed by VeriQ.'

CREATE TABLE `veriq_runs` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `initiator_user_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated initiator user.',
  `idempotency_key` varchar(200) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Idempotency key recorded for this row.',
  `request_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the request value.',
  `trigger_kind` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Trigger kind recorded for this row.',
  `reason_code` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Reason code recorded for this row.',
  `source` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Source recorded for this row.',
  `state` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'State recorded for this row.',
  `outcome` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Outcome recorded for this row.',
  `snapshot_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the snapshot value.',
  `plan_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated plan.',
  `plan_revision` int NOT NULL DEFAULT '0' COMMENT 'Plan revision recorded for this row.',
  `plan_sequence` int NOT NULL DEFAULT '0' COMMENT 'Plan sequence recorded for this row.',
  `requester_service_token_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated requester service token.',
  `has_plan_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the plan ID value is present.',
  `has_plan_revision` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the plan revision value is present.',
  `has_plan_sequence` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the plan sequence value is present.',
  `has_requester_service_token_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT
    'Whether the requester service token ID value is present.',
  `has_reason_code` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the reason code value is present.',
  `has_outcome` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the outcome value is present.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_runs_workspace_id_business_id` (`workspace_id`,`business_id`),
  UNIQUE KEY `unq_runs_workspace_id_idempotency_key` (`workspace_id`,`idempotency_key`),
  UNIQUE KEY `unq_runs_business_id` (`business_id`),
  KEY `idx_runs_initiator_user_id` (`initiator_user_id`),
  KEY `idx_runs_workspace_id_snapshot_hash` (`workspace_id`,`snapshot_hash`),
  KEY `idx_runs_workspace_id_plan_id` (`workspace_id`,`plan_id`),
  KEY `idx_runs_requester_service_token_id` (`requester_service_token_id`),
  KEY `idx_runs_plan_id_plan_sequence` (`plan_id`,`plan_sequence`),
  CONSTRAINT `fk_runs_initiator_user_id` FOREIGN KEY (`initiator_user_id`) REFERENCES `veriq_users` (`business_id`),
  CONSTRAINT `fk_runs_workspace_id` FOREIGN KEY (`workspace_id`) REFERENCES `veriq_workspaces` (`business_id`),
  CONSTRAINT `fk_runs_workspace_id_snapshot_hash` FOREIGN KEY (`workspace_id`, `snapshot_hash`) REFERENCES
    `veriq_artifacts` (`workspace_id`, `sha256`),
  CONSTRAINT `ck_run_plan_parts` CHECK (((`has_plan_id` = `has_plan_revision`) and (`has_plan_id` =
    `has_plan_sequence`))),
  CONSTRAINT `ck_runs_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_runs_optional_outcome` CHECK (((`has_outcome` in (0,1)) and ((`has_outcome` = 1) or
    (length(`outcome`) = 0)))),
  CONSTRAINT `ck_runs_optional_plan_id` CHECK (((`has_plan_id` in (0,1)) and ((`has_plan_id` = 1) or
    (length(`plan_id`) = 0)))),
  CONSTRAINT `ck_runs_optional_plan_revision` CHECK (((`has_plan_revision` in (0,1)) and ((`has_plan_revision` = 1)
    or (`plan_revision` = 0)))),
  CONSTRAINT `ck_runs_optional_plan_sequence` CHECK (((`has_plan_sequence` in (0,1)) and ((`has_plan_sequence` = 1)
    or (`plan_sequence` = 0)))),
  CONSTRAINT `ck_runs_optional_reason_code` CHECK (((`has_reason_code` in (0,1)) and ((`has_reason_code` = 1) or
    (length(`reason_code`) = 0)))),
  CONSTRAINT `ck_runs_optional_requester_service_token_id` CHECK (((`has_requester_service_token_id` in (0,1)) and
    ((`has_requester_service_token_id` = 1) or (length(`requester_service_token_id`) = 0))))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Runs records managed by VeriQ.'

CREATE TABLE `veriq_runtime_bindings` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `runtime_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated runtime.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `shared_with_workspace` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Shared with workspace recorded for this row.',
  `allow_credential_delivery` tinyint(1) NOT NULL DEFAULT '0' COMMENT
    'Allow credential delivery recorded for this row.',
  `active` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Active recorded for this row.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_runtime_bindings_runtime_id_workspace_id` (`runtime_id`,`workspace_id`),
  KEY `idx_runtime_bindings_workspace_id` (`workspace_id`),
  CONSTRAINT `fk_runtime_bindings_runtime_id` FOREIGN KEY (`runtime_id`) REFERENCES `veriq_runtimes`
    (`business_id`),
  CONSTRAINT `fk_runtime_bindings_workspace_id` FOREIGN KEY (`workspace_id`) REFERENCES `veriq_workspaces`
    (`business_id`),
  CONSTRAINT `ck_runtime_bindings_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Runtime bindings records managed by VeriQ.'

CREATE TABLE `veriq_runtime_enrollments` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `user_code_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the user code value.',
  `device_code_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the device code value.',
  `last_polled_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT
    'UTC time of the last polled event.',
  `request_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the request value.',
  `name` varchar(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL DEFAULT '' COMMENT
    'Name recorded for this row.',
  `capabilities` json NOT NULL COMMENT 'Capabilities recorded for this row.',
  `expires_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT 'UTC time of the expires event.',
  `runtime_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated runtime.',
  `consumed` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Consumed recorded for this row.',
  `has_last_polled_at` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the last polled at value is present.',
  `has_runtime_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the runtime ID value is present.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_runtime_enrollments_user_code_hash` (`user_code_hash`),
  UNIQUE KEY `unq_runtime_enrollments_device_code_hash` (`device_code_hash`),
  UNIQUE KEY `unq_runtime_enrollments_business_id` (`business_id`),
  KEY `idx_runtime_enrollments_runtime_id` (`runtime_id`),
  KEY `idx_runtime_enrollments_request_hash` (`request_hash`),
  CONSTRAINT `ck_runtime_enrollments_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_runtime_enrollments_optional_last_polled_at` CHECK (((`has_last_polled_at` in (0,1)) and
    ((`has_last_polled_at` = 1) or (`last_polled_at` = _utf8mb4'1970-01-01 00:00:00.000000')))),
  CONSTRAINT `ck_runtime_enrollments_optional_runtime_id` CHECK (((`has_runtime_id` in (0,1)) and ((`has_runtime_id`
    = 1) or (length(`runtime_id`) = 0))))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Runtime enrollments records managed by VeriQ.'

CREATE TABLE `veriq_runtime_grants` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `runtime_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated runtime.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `user_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated user.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_runtime_grants_runtime_id_workspace_id_user_id` (`runtime_id`,`workspace_id`,`user_id`),
  KEY `idx_runtime_grants_user_id` (`user_id`),
  CONSTRAINT `fk_runtime_grants_runtime_id_workspace_id` FOREIGN KEY (`runtime_id`, `workspace_id`) REFERENCES
    `veriq_runtime_bindings` (`runtime_id`, `workspace_id`),
  CONSTRAINT `fk_runtime_grants_user_id` FOREIGN KEY (`user_id`) REFERENCES `veriq_users` (`business_id`),
  CONSTRAINT `ck_runtime_grants_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Runtime grants records managed by VeriQ.'

CREATE TABLE `veriq_runtime_service_owners` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `source_row_id` bigint NOT NULL DEFAULT '0' COMMENT
    'Internal identifier of the source row represented by this relation.',
  `owner_service_account_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated owner service account.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_runtime_service_owners_source_row_id` (`source_row_id`),
  KEY `idx_runtime_service_owners_owner_service_account_id` (`owner_service_account_id`),
  CONSTRAINT `fk_runtime_service_owners_owner_service_account_id` FOREIGN KEY (`owner_service_account_id`)
    REFERENCES `veriq_service_accounts` (`business_id`),
  CONSTRAINT `fk_runtime_service_owners_source_row_id` FOREIGN KEY (`source_row_id`) REFERENCES `veriq_runtimes`
    (`id`) ON DELETE CASCADE,
  CONSTRAINT `ck_runtime_service_owners_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Runtime service owners records managed by VeriQ.'

CREATE TABLE `veriq_runtime_tokens` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `runtime_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated runtime.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `token_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the token value.',
  `expires_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT 'UTC time of the expires event.',
  `revoked` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Revoked recorded for this row.',
  `rotation_request_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated rotation request.',
  `successor_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the successor value.',
  `has_rotation_request_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT
    'Whether the rotation request ID value is present.',
  `has_successor_hash` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the successor hash value is present.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_runtime_tokens_token_hash` (`token_hash`),
  UNIQUE KEY `unq_runtime_tokens_business_id` (`business_id`),
  KEY `idx_runtime_tokens_runtime_id_workspace_id` (`runtime_id`,`workspace_id`),
  CONSTRAINT `fk_runtime_tokens_runtime_id_workspace_id` FOREIGN KEY (`runtime_id`, `workspace_id`) REFERENCES
    `veriq_runtime_bindings` (`runtime_id`, `workspace_id`),
  CONSTRAINT `ck_runtime_tokens_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_runtime_tokens_optional_rotation_request_id` CHECK (((`has_rotation_request_id` in (0,1)) and
    ((`has_rotation_request_id` = 1) or (length(`rotation_request_id`) = 0)))),
  CONSTRAINT `ck_runtime_tokens_optional_successor_hash` CHECK (((`has_successor_hash` in (0,1)) and
    ((`has_successor_hash` = 1) or (length(`successor_hash`) = 0))))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Runtime tokens records managed by VeriQ.'

CREATE TABLE `veriq_runtime_user_owners` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `source_row_id` bigint NOT NULL DEFAULT '0' COMMENT
    'Internal identifier of the source row represented by this relation.',
  `owner_user_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated owner user.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_runtime_user_owners_source_row_id` (`source_row_id`),
  KEY `idx_runtime_user_owners_owner_user_id` (`owner_user_id`),
  CONSTRAINT `fk_runtime_user_owners_owner_user_id` FOREIGN KEY (`owner_user_id`) REFERENCES `veriq_users`
    (`business_id`),
  CONSTRAINT `fk_runtime_user_owners_source_row_id` FOREIGN KEY (`source_row_id`) REFERENCES `veriq_runtimes` (`id`)
    ON DELETE CASCADE,
  CONSTRAINT `ck_runtime_user_owners_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Runtime user owners records managed by VeriQ.'

CREATE TABLE `veriq_runtimes` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `owner_user_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated owner user.',
  `owner_service_account_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated owner service account.',
  `name` varchar(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL DEFAULT '' COMMENT
    'Name recorded for this row.',
  `location` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Location recorded for this row.',
  `trust_status` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Trust status recorded for this row.',
  `capabilities` json NOT NULL COMMENT 'Capabilities recorded for this row.',
  `last_seen_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT
    'UTC time of the last seen event.',
  `has_owner_service_account_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT
    'Whether the owner service account ID value is present.',
  `has_owner_user_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the owner user ID value is present.',
  `has_last_seen_at` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the last seen at value is present.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_runtimes_business_id` (`business_id`),
  KEY `idx_runtimes_owner_user_id` (`owner_user_id`),
  KEY `idx_runtimes_owner_service_account_id` (`owner_service_account_id`),
  CONSTRAINT `ck_runtime_one_owner` CHECK (((`has_owner_user_id` = 0) <> (`has_owner_service_account_id` = 0))),
  CONSTRAINT `ck_runtimes_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_runtimes_optional_last_seen_at` CHECK (((`has_last_seen_at` in (0,1)) and ((`has_last_seen_at` = 1)
    or (`last_seen_at` = _utf8mb4'1970-01-01 00:00:00.000000')))),
  CONSTRAINT `ck_runtimes_optional_owner_service_account_id` CHECK (((`has_owner_service_account_id` in (0,1)) and
    ((`has_owner_service_account_id` = 1) or (length(`owner_service_account_id`) = 0)))),
  CONSTRAINT `ck_runtimes_optional_owner_user_id` CHECK (((`has_owner_user_id` in (0,1)) and ((`has_owner_user_id` =
    1) or (length(`owner_user_id`) = 0))))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Runtimes records managed by VeriQ.'

CREATE TABLE `veriq_schema_version` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `version_num` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the database migration revision.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:DJANGO' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:DJANGO' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_schema_version_version_num` (`version_num`),
  CONSTRAINT `ck_schema_version_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Applied database migration revisions.'

CREATE TABLE `veriq_secret_refs` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `key` varchar(200) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT 'Key recorded for this row.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_secret_refs_workspace_id_key` (`workspace_id`,`key`),
  CONSTRAINT `fk_secret_refs_workspace_id` FOREIGN KEY (`workspace_id`) REFERENCES `veriq_workspaces`
    (`business_id`),
  CONSTRAINT `ck_secret_refs_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Secret refs records managed by VeriQ.'

CREATE TABLE `veriq_secret_versions` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `secret_ref` varchar(200) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Secret ref recorded for this row.',
  `key_id` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated key.',
  `nonce` longblob NOT NULL DEFAULT (X'') COMMENT 'Nonce associated with the encrypted value.',
  `ciphertext` longblob NOT NULL DEFAULT (X'') COMMENT 'Authenticated ciphertext for the protected value.',
  `allowed_identity_ids` json NOT NULL COMMENT 'Allowed identity ids recorded for this row.',
  `revoked` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Revoked recorded for this row.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_secret_versions_workspace_id_business_id` (`workspace_id`,`business_id`),
  UNIQUE KEY `unq_secret_versions_business_id` (`business_id`),
  KEY `idx_secret_versions_workspace_id_secret_ref` (`workspace_id`,`secret_ref`),
  CONSTRAINT `fk_secret_versions_workspace_id_secret_ref` FOREIGN KEY (`workspace_id`, `secret_ref`) REFERENCES
    `veriq_secret_refs` (`workspace_id`, `key`),
  CONSTRAINT `ck_secret_versions_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Secret versions records managed by VeriQ.'

CREATE TABLE `veriq_service_accounts` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `name` varchar(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL DEFAULT '' COMMENT
    'Name recorded for this row.',
  `disabled` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Disabled recorded for this row.',
  `initiator_user_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated initiator user.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_service_accounts_business_id` (`business_id`),
  KEY `idx_service_accounts_initiator_user_id` (`initiator_user_id`),
  KEY `idx_service_accounts_workspace_id` (`workspace_id`),
  CONSTRAINT `fk_service_accounts_initiator_user_id` FOREIGN KEY (`initiator_user_id`) REFERENCES `veriq_users`
    (`business_id`),
  CONSTRAINT `fk_service_accounts_workspace_id` FOREIGN KEY (`workspace_id`) REFERENCES `veriq_workspaces`
    (`business_id`),
  CONSTRAINT `ck_service_accounts_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Service accounts records managed by VeriQ.'

CREATE TABLE `veriq_service_tokens` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `service_account_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated service account.',
  `token_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the token value.',
  `purpose` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Purpose recorded for this row.',
  `expires_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT 'UTC time of the expires event.',
  `consumed_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT 'UTC time of the consumed event.',
  `revoked_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT 'UTC time of the revoked event.',
  `operation_scopes` json DEFAULT NULL COMMENT 'Operation scopes recorded for this row.',
  `plan_scopes` json DEFAULT NULL COMMENT 'Plan scopes recorded for this row.',
  `has_consumed_at` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the consumed at value is present.',
  `has_revoked_at` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the revoked at value is present.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_service_tokens_token_hash` (`token_hash`),
  UNIQUE KEY `unq_service_tokens_business_id` (`business_id`),
  KEY `idx_service_tokens_service_account_id` (`service_account_id`),
  CONSTRAINT `fk_service_tokens_service_account_id` FOREIGN KEY (`service_account_id`) REFERENCES
    `veriq_service_accounts` (`business_id`),
  CONSTRAINT `ck_service_tokens_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_service_tokens_optional_consumed_at` CHECK (((`has_consumed_at` in (0,1)) and ((`has_consumed_at` =
    1) or (`consumed_at` = _utf8mb4'1970-01-01 00:00:00.000000')))),
  CONSTRAINT `ck_service_tokens_optional_revoked_at` CHECK (((`has_revoked_at` in (0,1)) and ((`has_revoked_at` = 1)
    or (`revoked_at` = _utf8mb4'1970-01-01 00:00:00.000000'))))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Service tokens records managed by VeriQ.'

CREATE TABLE `veriq_table_queries` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `user_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated user.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `kind` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Kind recorded for this row.',
  `revision` bigint NOT NULL DEFAULT '0' COMMENT 'Revision recorded for this row.',
  `byte_count` bigint NOT NULL DEFAULT '0' COMMENT 'Number of byte entries.',
  `expires_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT 'UTC time of the expires event.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_table_queries_business_id` (`business_id`),
  KEY `idx_table_queries_workspace_id` (`workspace_id`),
  KEY `idx_table_queries_user_id` (`user_id`),
  KEY `idx_table_queries_expires_at_business_id` (`expires_at`,`business_id`),
  CONSTRAINT `fk_table_queries_user_id` FOREIGN KEY (`user_id`) REFERENCES `veriq_users` (`business_id`),
  CONSTRAINT `fk_table_queries_workspace_id` FOREIGN KEY (`workspace_id`) REFERENCES `veriq_workspaces`
    (`business_id`),
  CONSTRAINT `ck_table_queries_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Table queries records managed by VeriQ.'

CREATE TABLE `veriq_table_query_rows` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `query_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated query.',
  `row_id` varchar(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated row.',
  `position` int NOT NULL DEFAULT '0' COMMENT 'Position recorded for this row.',
  `value` json NOT NULL COMMENT 'Value recorded for this row.',
  `search_text` mediumtext CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL COMMENT
    'Search text recorded for this row.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_table_query_rows_query_id_position` (`query_id`,`position`),
  UNIQUE KEY `unq_table_query_rows_query_id_row_id` (`query_id`,`row_id`),
  CONSTRAINT `fk_table_query_rows_query_id` FOREIGN KEY (`query_id`) REFERENCES `veriq_table_queries`
    (`business_id`) ON DELETE CASCADE,
  CONSTRAINT `ck_table_query_rows_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Table query rows records managed by VeriQ.'

CREATE TABLE `veriq_user_sessions` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `user_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated user.',
  `token_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the token value.',
  `expires_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT 'UTC time of the expires event.',
  `browser` varchar(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Browser recorded for this row.',
  `operating_system` varchar(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Operating system recorded for this row.',
  `last_active_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT
    'UTC time of the last active event.',
  `browser_version` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Browser version recorded for this row.',
  `operating_system_version` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Operating system version recorded for this row.',
  `has_browser` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the browser value is present.',
  `has_operating_system` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the operating system value is present.',
  `has_browser_version` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the browser version value is present.',
  `has_operating_system_version` tinyint(1) NOT NULL DEFAULT '0' COMMENT
    'Whether the operating system version value is present.',
  `has_last_active_at` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the last active at value is present.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_user_sessions_token_hash` (`token_hash`),
  UNIQUE KEY `unq_user_sessions_business_id` (`business_id`),
  KEY `idx_user_sessions_user_id` (`user_id`),
  CONSTRAINT `fk_user_sessions_user_id` FOREIGN KEY (`user_id`) REFERENCES `veriq_users` (`business_id`),
  CONSTRAINT `ck_user_sessions_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_user_sessions_optional_browser` CHECK (((`has_browser` in (0,1)) and ((`has_browser` = 1) or
    (length(`browser`) = 0)))),
  CONSTRAINT `ck_user_sessions_optional_browser_version` CHECK (((`has_browser_version` in (0,1)) and
    ((`has_browser_version` = 1) or (length(`browser_version`) = 0)))),
  CONSTRAINT `ck_user_sessions_optional_last_active_at` CHECK (((`has_last_active_at` in (0,1)) and
    ((`has_last_active_at` = 1) or (`last_active_at` = _utf8mb4'1970-01-01 00:00:00.000000')))),
  CONSTRAINT `ck_user_sessions_optional_operating_system` CHECK (((`has_operating_system` in (0,1)) and
    ((`has_operating_system` = 1) or (length(`operating_system`) = 0)))),
  CONSTRAINT `ck_user_sessions_optional_operating_system_version` CHECK (((`has_operating_system_version` in (0,1))
    and ((`has_operating_system_version` = 1) or (length(`operating_system_version`) = 0))))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='User sessions records managed by VeriQ.'

CREATE TABLE `veriq_user_tokens` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `user_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated user.',
  `token_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the token value.',
  `expires_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT 'UTC time of the expires event.',
  `consumed` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Consumed recorded for this row.',
  `issued_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT 'UTC time of the issued event.',
  `has_issued_at` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the issued at value is present.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_user_tokens_token_hash` (`token_hash`),
  UNIQUE KEY `unq_user_tokens_business_id` (`business_id`),
  KEY `idx_user_tokens_user_id` (`user_id`),
  CONSTRAINT `fk_user_tokens_user_id` FOREIGN KEY (`user_id`) REFERENCES `veriq_users` (`business_id`),
  CONSTRAINT `ck_user_tokens_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_user_tokens_optional_issued_at` CHECK (((`has_issued_at` in (0,1)) and ((`has_issued_at` = 1) or
    (`issued_at` = _utf8mb4'1970-01-01 00:00:00.000000'))))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='User tokens records managed by VeriQ.'

CREATE TABLE `veriq_users` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `email` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci NOT NULL DEFAULT '' COMMENT
    'Case-insensitive email address of the employee.',
  `display_name` varchar(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL DEFAULT '' COMMENT
    'Display name recorded for this row.',
  `password_hash` varchar(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Password verification hash for the employee.',
  `disabled` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Disabled recorded for this row.',
  `system_admin` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'System admin recorded for this row.',
  `oauth_revoked_before` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT
    'UTC cutoff used to reject earlier OAuth authentication.',
  `has_oauth_revoked_before` tinyint(1) NOT NULL DEFAULT '0' COMMENT
    'Whether the OAuth revoked before value is present.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_users_email` (`email`),
  UNIQUE KEY `unq_users_business_id` (`business_id`),
  CONSTRAINT `ck_users_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_users_optional_oauth_revoked_before` CHECK (((`has_oauth_revoked_before` in (0,1)) and
    ((`has_oauth_revoked_before` = 1) or (`oauth_revoked_before` = _utf8mb4'1970-01-01 00:00:00.000000'))))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Employee accounts and their authentication state.'

CREATE TABLE `veriq_validation_receipts` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `resource_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated resource.',
  `job_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated job.',
  `revision` bigint NOT NULL DEFAULT '0' COMMENT 'Revision recorded for this row.',
  `source_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the source value.',
  `engine_version` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Engine version recorded for this row.',
  `compiled_bundle_sha256` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Compiled bundle SHA-256 recorded for this row.',
  `runtime_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated runtime.',
  `attempt_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated attempt.',
  `compiler_trust` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Compiler trust recorded for this row.',
  `validated_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT
    'UTC time of the validated event.',
  `server_compilation_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated server compilation.',
  `has_runtime_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the runtime ID value is present.',
  `has_attempt_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the attempt ID value is present.',
  `has_server_compilation_id` tinyint(1) NOT NULL DEFAULT '0' COMMENT
    'Whether the server compilation ID value is present.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_validation_receipts_job_id` (`job_id`),
  UNIQUE KEY `unq_validation_receipts_business_id` (`business_id`),
  KEY `idx_validation_receipts_workspace_id_compiled_bundle_sha256` (`workspace_id`,`compiled_bundle_sha256`),
  KEY `idx_validation_receipts_workspace_id_resource_id` (`workspace_id`,`resource_id`),
  KEY `idx_validation_receipts_workspace_id_job_id_attempt_4d37f920431d`
    (`workspace_id`,`job_id`,`attempt_id`,`runtime_id`),
  KEY `idx_validation_receipts_workspace_id_job_id_server__09e0a18edc92`
    (`workspace_id`,`job_id`,`server_compilation_id`),
  KEY `idx_validation_receipts_workspace_id_job_id` (`workspace_id`,`job_id`),
  CONSTRAINT `fk_validation_receipts_workspace_id_compiled_bundle_sha256` FOREIGN KEY (`workspace_id`,
    `compiled_bundle_sha256`) REFERENCES `veriq_artifacts` (`workspace_id`, `sha256`),
  CONSTRAINT `fk_validation_receipts_workspace_id_job_id` FOREIGN KEY (`workspace_id`, `job_id`) REFERENCES
    `veriq_jobs` (`workspace_id`, `business_id`),
  CONSTRAINT `fk_validation_receipts_workspace_id_resource_id` FOREIGN KEY (`workspace_id`, `resource_id`)
    REFERENCES `veriq_resources` (`workspace_id`, `business_id`),
  CONSTRAINT `ck_validation_provenance` CHECK ((((`has_server_compilation_id` = 0) and (`has_runtime_id` = 1) and
    (`has_attempt_id` = 1)) or ((`has_server_compilation_id` = 1) and (`has_runtime_id` = 0) and (`has_attempt_id` =
    0)))),
  CONSTRAINT `ck_validation_receipts_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_validation_receipts_optional_attempt_id` CHECK (((`has_attempt_id` in (0,1)) and ((`has_attempt_id`
    = 1) or (length(`attempt_id`) = 0)))),
  CONSTRAINT `ck_validation_receipts_optional_runtime_id` CHECK (((`has_runtime_id` in (0,1)) and ((`has_runtime_id`
    = 1) or (length(`runtime_id`) = 0)))),
  CONSTRAINT `ck_validation_receipts_optional_server_compilation_id` CHECK (((`has_server_compilation_id` in (0,1))
    and ((`has_server_compilation_id` = 1) or (length(`server_compilation_id`) = 0))))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Validation receipts records managed by VeriQ.'

CREATE TABLE `veriq_validation_runtime_sources` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `source_row_id` bigint NOT NULL DEFAULT '0' COMMENT
    'Internal identifier of the source row represented by this relation.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `job_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated job.',
  `attempt_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated attempt.',
  `runtime_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated runtime.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_validation_runtime_sources_source_row_id` (`source_row_id`),
  KEY `idx_validation_runtime_sources_workspace_id_job_id__031ad1f5b26a`
    (`workspace_id`,`job_id`,`attempt_id`,`runtime_id`),
  CONSTRAINT `fk_validation_runtime_sources_source_row_id` FOREIGN KEY (`source_row_id`) REFERENCES
    `veriq_validation_receipts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_validation_runtime_sources_workspace_id_job_id_att_ca9eecfef5` FOREIGN KEY (`workspace_id`,
    `job_id`, `attempt_id`, `runtime_id`) REFERENCES `veriq_attempts` (`workspace_id`, `job_id`, `business_id`,
    `runtime_id`),
  CONSTRAINT `ck_validation_runtime_sources_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Validation runtime sources records managed by VeriQ.'

CREATE TABLE `veriq_validation_server_sources` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `source_row_id` bigint NOT NULL DEFAULT '0' COMMENT
    'Internal identifier of the source row represented by this relation.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `job_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated job.',
  `server_compilation_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated server compilation.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_validation_server_sources_source_row_id` (`source_row_id`),
  KEY `idx_validation_server_sources_workspace_id_job_id_s_9ddf4c1b524f`
    (`workspace_id`,`job_id`,`server_compilation_id`),
  CONSTRAINT `fk_validation_server_sources_source_row_id` FOREIGN KEY (`source_row_id`) REFERENCES
    `veriq_validation_receipts` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_validation_server_sources_workspace_id_job_id_serv_d2037cd7f5` FOREIGN KEY (`workspace_id`,
    `job_id`, `server_compilation_id`) REFERENCES `veriq_job_server_compilations` (`workspace_id`, `business_id`,
    `server_compilation_id`),
  CONSTRAINT `ck_validation_server_sources_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Validation server sources records managed by VeriQ.'

CREATE TABLE `veriq_workspace_invites` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `email` varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_ci NOT NULL DEFAULT '' COMMENT
    'Case-insensitive email address of the employee.',
  `role` varchar(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Role recorded for this row.',
  `token_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Digest of the token value.',
  `expires_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT 'UTC time of the expires event.',
  `consumed` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Consumed recorded for this row.',
  `revoked` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Revoked recorded for this row.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_workspace_invites_token_hash` (`token_hash`),
  UNIQUE KEY `unq_workspace_invites_business_id` (`business_id`),
  KEY `idx_workspace_invites_workspace_id` (`workspace_id`),
  CONSTRAINT `fk_workspace_invites_workspace_id` FOREIGN KEY (`workspace_id`) REFERENCES `veriq_workspaces`
    (`business_id`),
  CONSTRAINT `ck_workspace_invites_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Workspace invites records managed by VeriQ.'

CREATE TABLE `veriq_workspace_members` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Business identifier of the owning workspace.',
  `user_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Identifier of the associated user.',
  `role` varchar(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Role recorded for this row.',
  `status` varchar(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Status recorded for this row.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_workspace_members_workspace_id_user_id` (`workspace_id`,`user_id`),
  KEY `idx_workspace_members_user_id` (`user_id`),
  CONSTRAINT `fk_workspace_members_user_id` FOREIGN KEY (`user_id`) REFERENCES `veriq_users` (`business_id`),
  CONSTRAINT `fk_workspace_members_workspace_id` FOREIGN KEY (`workspace_id`) REFERENCES `veriq_workspaces`
    (`business_id`),
  CONSTRAINT `ck_workspace_members_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Workspace members records managed by VeriQ.'

CREATE TABLE `veriq_workspaces` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable public business identifier.',
  `key` varchar(200) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT 'Key recorded for this row.',
  `name` varchar(200) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs NOT NULL DEFAULT '' COMMENT
    'Name recorded for this row.',
  `archived` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Archived recorded for this row.',
  `role_policy` json NOT NULL DEFAULT (json_object()) COMMENT 'Workspace role policy and its version.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_workspaces_key` (`key`),
  UNIQUE KEY `unq_workspaces_business_id` (`business_id`),
  CONSTRAINT `ck_workspaces_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Workspace identities, settings and lifecycle state.'
