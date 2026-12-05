CREATE TABLE `veriq_requirement_documents` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT
    'Immutable document revision identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT
    'Business identifier of the owning workspace.',
  `key` varchar(200) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Stable workspace document key.',
  `revision` int unsigned NOT NULL COMMENT 'Monotonically increasing document revision.',
  `source_name` varchar(200) NOT NULL COMMENT 'Name of the imported file.',
  `source_format` varchar(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Format of the imported file.',
  `content_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT
    'SHA-256 digest of the original file.',
  `source_fragments` json NOT NULL COMMENT 'Parsed requirement fragments with their original locations.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_requirement_documents_business_id` (`business_id`),
  UNIQUE KEY `unq_requirement_documents_workspace_id` (`workspace_id`,`business_id`),
  UNIQUE KEY `unq_requirement_documents_workspace_key_revision` (`workspace_id`,`key`,`revision`),
  CONSTRAINT `fk_requirement_documents_workspace` FOREIGN KEY (`workspace_id`)
    REFERENCES `veriq_workspaces` (`business_id`),
  CONSTRAINT `ck_requirement_documents_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_requirement_documents_revision` CHECK ((`revision` > 0))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Immutable requirement source revisions managed by VeriQ.'
