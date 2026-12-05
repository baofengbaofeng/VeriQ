CREATE TABLE `veriq_workspace_evidence_sources` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Owning workspace identifier.',
  `revision` int unsigned NOT NULL DEFAULT '1' COMMENT 'Revision of the saved evidence source configuration.',
  `source_repository_url` varchar(512) NOT NULL DEFAULT '' COMMENT 'Source repository URL configured for evidence.',
  `source_repository_ref` varchar(255) NOT NULL DEFAULT ''
    COMMENT 'Source repository reference configured for evidence.',
  `knowledge_repository_url` varchar(512) NOT NULL DEFAULT ''
    COMMENT 'Knowledge repository URL configured for evidence.',
  `knowledge_repository_ref` varchar(255) NOT NULL DEFAULT '' COMMENT
    'Knowledge repository reference configured for evidence.',
  `log_source_key` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Key of the accepted log source registered in this workspace.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_workspace_evidence_sources_workspace_id` (`workspace_id`),
  CONSTRAINT `fk_workspace_evidence_sources_workspace` FOREIGN KEY (`workspace_id`)
    REFERENCES `veriq_workspaces` (`business_id`),
  CONSTRAINT `ck_workspace_evidence_sources_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_workspace_evidence_sources_revision` CHECK ((`revision` > 0))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Current workspace repository and system log evidence source configuration.'
