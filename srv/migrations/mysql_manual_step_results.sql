CREATE TABLE `veriq_manual_step_results` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Owning workspace identifier.',
  `execution_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Manual execution identifier.',
  `step_number` smallint unsigned NOT NULL COMMENT 'One-based position of the frozen manual step.',
  `outcome` varchar(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Observed result of the step.',
  `observation` text NOT NULL COMMENT 'Observations and textual execution evidence collected by the tester.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_manual_step_results_execution_step` (`workspace_id`,`execution_id`,`step_number`),
  CONSTRAINT `fk_manual_step_results_execution` FOREIGN KEY (`workspace_id`,`execution_id`)
    REFERENCES `veriq_manual_executions` (`workspace_id`,`business_id`),
  CONSTRAINT `ck_manual_step_results_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_manual_step_results_position` CHECK ((`step_number` between 1 and 100)),
  CONSTRAINT `ck_manual_step_results_outcome` CHECK ((`outcome` in ('PASSED','FAILED','BLOCKED')))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Manual step outcomes and their observations.'
