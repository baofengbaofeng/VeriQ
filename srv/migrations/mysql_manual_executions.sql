CREATE TABLE `veriq_manual_executions` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Manual execution identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Owning workspace identifier.',
  `assignee_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL
    COMMENT 'Employee assigned to this execution.',
  `title` varchar(200) NOT NULL COMMENT 'Title displayed for the manual scenario.',
  `case_version_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NULL COMMENT 'Optional related published case.',
  `document_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NULL COMMENT 'Optional related requirement revision.',
  `retest_of_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NULL
    COMMENT 'Original manual execution for a retest.',
  `steps_json` json NOT NULL COMMENT 'Frozen ordered manual test instructions and expected outcomes.',
  `state` varchar(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Current manual execution state.',
  `revision` int unsigned NOT NULL COMMENT 'Optimistic revision of the manual execution.',
  `request_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Digest of the assignment intent.',
  `completed_at` datetime(6) NULL COMMENT 'UTC time of manual execution completion.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_manual_executions_business_id` (`business_id`),
  UNIQUE KEY `unq_manual_executions_workspace` (`workspace_id`,`business_id`),
  KEY `idx_manual_executions_assignee` (`workspace_id`,`assignee_id`,`state`),
  CONSTRAINT `fk_manual_executions_workspace` FOREIGN KEY (`workspace_id`)
    REFERENCES `veriq_workspaces` (`business_id`),
  CONSTRAINT `fk_manual_executions_assignee` FOREIGN KEY (`assignee_id`) REFERENCES `veriq_users` (`business_id`),
  CONSTRAINT `fk_manual_executions_case` FOREIGN KEY (`workspace_id`,`case_version_id`)
    REFERENCES `veriq_resource_versions` (`workspace_id`,`business_id`),
  CONSTRAINT `fk_manual_executions_requirement` FOREIGN KEY (`workspace_id`,`document_id`)
    REFERENCES `veriq_requirement_documents` (`workspace_id`,`business_id`),
  CONSTRAINT `fk_manual_executions_previous` FOREIGN KEY (`workspace_id`,`retest_of_id`)
    REFERENCES `veriq_manual_executions` (`workspace_id`,`business_id`),
  CONSTRAINT `ck_manual_executions_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_manual_executions_revision` CHECK ((`revision` > 0)),
  CONSTRAINT `ck_manual_executions_state` CHECK ((`state` in ('PENDING','IN_PROGRESS','PASSED','FAILED','BLOCKED'))),
  CONSTRAINT `ck_manual_executions_completed` CHECK
    (((`state` in ('PASSED','FAILED','BLOCKED')) = (`completed_at` is not null)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Assigned manual test executions and their frozen instructions.'
