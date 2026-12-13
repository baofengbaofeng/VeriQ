CREATE TABLE `veriq_database_evidence` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Public snapshot identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Owning workspace identifier.',
  `run_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Original online run identifier.',
  `attempt_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Original attempt identifier.',
  `connection_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT
    'Approved workspace connection identifier.',
  `request_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT
    'Caller request identifier for replay.',
  `connection_revision` int unsigned NOT NULL COMMENT 'Frozen source policy revision.',
  `request_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Canonical request digest.',
  `result` json NOT NULL COMMENT 'Bounded redacted observation and rule verdict.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_database_evidence_business_id` (`business_id`),
  UNIQUE KEY `unq_database_evidence_request` (`workspace_id`,`created_by`,`request_id`),
  KEY `idx_database_evidence_run` (`workspace_id`,`run_id`,`id`),
  KEY `idx_database_evidence_attempt` (`workspace_id`,`attempt_id`),
  KEY `idx_database_evidence_connection` (`workspace_id`,`connection_id`),
  CONSTRAINT `fk_database_evidence_run` FOREIGN KEY (`workspace_id`,`run_id`)
    REFERENCES `veriq_runs` (`workspace_id`,`business_id`) ON DELETE CASCADE,
  CONSTRAINT `fk_database_evidence_attempt` FOREIGN KEY (`workspace_id`,`attempt_id`)
    REFERENCES `veriq_attempts` (`workspace_id`,`business_id`) ON DELETE CASCADE,
  CONSTRAINT `fk_database_evidence_connection` FOREIGN KEY (`workspace_id`,`connection_id`)
    REFERENCES `veriq_workspace_evidence_connections` (`workspace_id`,`business_id`),
  CONSTRAINT `ck_database_evidence_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Immutable redacted database evidence for online attempts.'
