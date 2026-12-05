CREATE TABLE `veriq_test_defects` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Test defect identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Owning workspace identifier.',
  `manual_execution_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NULL COMMENT 'Originating manual execution.',
  `case_execution_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NULL
    COMMENT 'Originating automated case result.',
  `retest_execution_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NULL
    COMMENT 'Related manual execution retest.',
  `retest_case_execution_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NULL COMMENT 'Related automated retest.',
  `title` varchar(200) NOT NULL COMMENT 'Short description of the observed defect.',
  `description` text NOT NULL COMMENT 'Observed defect context supplied by the tester.',
  `issue_key` varchar(100) NOT NULL COMMENT 'Optional reference identifier in the external issue tracker.',
  `state` varchar(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Current defect verification state.',
  `revision` int unsigned NOT NULL COMMENT 'Optimistic revision of the defect record.',
  `request_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Digest of the creation intent.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_test_defects_business_id` (`business_id`),
  KEY `idx_test_defects_workspace_state` (`workspace_id`,`state`),
  CONSTRAINT `fk_test_defects_manual_source` FOREIGN KEY (`workspace_id`,`manual_execution_id`)
    REFERENCES `veriq_manual_executions` (`workspace_id`,`business_id`),
  CONSTRAINT `fk_test_defects_automated_source` FOREIGN KEY (`workspace_id`,`case_execution_id`)
    REFERENCES `veriq_case_executions` (`workspace_id`,`business_id`),
  CONSTRAINT `fk_test_defects_manual_retest` FOREIGN KEY (`workspace_id`,`retest_execution_id`)
    REFERENCES `veriq_manual_executions` (`workspace_id`,`business_id`),
  CONSTRAINT `fk_test_defects_automated_retest` FOREIGN KEY (`workspace_id`,`retest_case_execution_id`)
    REFERENCES `veriq_case_executions` (`workspace_id`,`business_id`),
  CONSTRAINT `ck_test_defects_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_test_defects_revision` CHECK ((`revision` > 0)),
  CONSTRAINT `ck_test_defects_state` CHECK ((`state` in ('OPEN','IN_PROGRESS','READY_FOR_RETEST','CLOSED'))),
  CONSTRAINT `ck_test_defects_source` CHECK (((`manual_execution_id` is null) <> (`case_execution_id` is null))),
  CONSTRAINT `ck_test_defects_retest` CHECK (((`retest_execution_id` is null) or (`retest_case_execution_id` is null))),
  CONSTRAINT `ck_test_defects_closed` CHECK
    (((`state` <> 'CLOSED') or ((`retest_execution_id` is not null) or (`retest_case_execution_id` is not null))))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Defects anchored to manual or automated execution evidence.'
