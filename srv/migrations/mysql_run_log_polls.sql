CREATE TABLE `veriq_run_log_polls` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Owning workspace identifier.',
  `run_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Run whose log polling is scheduled.',
  `has_lease` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether a collector holds the polling lease.',
  `lease_token` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Fence for the current poll.',
  `lease_until` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT
    'UTC expiry of the current polling lease.',
  `next_due_at` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT
    'Earliest UTC time of the next poll.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_run_log_polls_run` (`workspace_id`,`run_id`),
  CONSTRAINT `fk_run_log_polls_run` FOREIGN KEY (`workspace_id`,`run_id`)
    REFERENCES `veriq_runs` (`workspace_id`,`business_id`) ON DELETE CASCADE,
  CONSTRAINT `ck_run_log_polls_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_run_log_polls_lease` CHECK (
    (`has_lease` = 0 AND length(`lease_token`) = 0 AND `lease_until` = TIMESTAMP '1970-01-01 00:00:00') OR
    (`has_lease` = 1 AND length(`lease_token`) > 0 AND `lease_until` > TIMESTAMP '1970-01-01 00:00:00')
  )
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Scheduling and lease state for automatic run log collection.'
