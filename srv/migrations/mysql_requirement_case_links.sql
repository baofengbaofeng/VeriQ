CREATE TABLE `veriq_requirement_case_links` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Stable link identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Owning workspace identifier.',
  `document_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Requirement revision identifier.',
  `case_version_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT
    'Published case version identifier.',
  `source_location` varchar(255) NOT NULL COMMENT 'Canonical JSON locator in the imported document.',
  `expectation_hash` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT
    'SHA-256 digest of the linked source text.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_requirement_case_links_business_id` (`business_id`),
  UNIQUE KEY `unq_requirement_case_links_coverage`
    (`workspace_id`,`document_id`,`source_location`,`case_version_id`),
  KEY `idx_requirement_case_links_case_version` (`workspace_id`,`case_version_id`),
  CONSTRAINT `fk_requirement_case_links_document` FOREIGN KEY (`workspace_id`,`document_id`)
    REFERENCES `veriq_requirement_documents` (`workspace_id`,`business_id`),
  CONSTRAINT `fk_requirement_case_links_case_version` FOREIGN KEY (`workspace_id`,`case_version_id`)
    REFERENCES `veriq_resource_versions` (`workspace_id`,`business_id`),
  CONSTRAINT `ck_requirement_case_links_deleted` CHECK ((`deleted` in (0,1)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Links from exact requirement evidence to published case versions.'
