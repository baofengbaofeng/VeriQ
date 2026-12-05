CREATE TABLE `veriq_run_system_logs` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL
    COMMENT 'Stable public log event identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Owning workspace identifier.',
  `run_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Run that received this log event.',
  `source_key` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Verified source of this log event.',
  `event_hash` char(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL
    COMMENT 'SHA-256 digest of the accepted log event.',
  `event_at` datetime(6) NOT NULL COMMENT 'UTC occurrence time of the log event.',
  `level` varchar(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Log severity level.',
  `service` varchar(200) NOT NULL COMMENT 'Service that reported this log event.',
  `message` text NOT NULL COMMENT 'Redacted system log message.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_run_system_logs_business_id` (`business_id`),
  UNIQUE KEY `unq_run_system_logs_event` (`workspace_id`,`run_id`,`source_key`,`event_hash`),
  KEY `idx_run_system_logs_occurrence` (`workspace_id`,`run_id`,`event_at`,`id`),
  KEY `idx_run_system_logs_retention` (`created_at`,`id`),
  CONSTRAINT `fk_run_system_logs_run` FOREIGN KEY (`workspace_id`,`run_id`)
    REFERENCES `veriq_runs` (`workspace_id`,`business_id`),
  CONSTRAINT `ck_run_system_logs_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_run_system_logs_event_hash_length` CHECK ((length(`event_hash`) = 64))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Redacted system log evidence scoped to a VeriQ run and verified source.'
