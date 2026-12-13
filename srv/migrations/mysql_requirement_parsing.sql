CREATE TABLE `veriq_requirement_parsing` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Owning workspace identifier.',
  `document_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT
    'Immutable requirement revision identifier.',
  `state` varchar(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'State of automatic parsing.',
  `parse_cycle` int unsigned NOT NULL DEFAULT 1 COMMENT 'Explicit request generation for worker idempotency.',
  `attempt_count` int unsigned NOT NULL DEFAULT 0 COMMENT 'Number of worker claims made for this parse.',
  `lease_token` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Fence identifying the current worker claim.',
  `lease_until` datetime(6) NOT NULL DEFAULT '1970-01-01 00:00:00.000000' COMMENT
    'UTC expiry of the current worker claim.',
  `error_code` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '' COMMENT
    'Stable code for terminal parsing failures.',
  `automatic_text` longtext NOT NULL COMMENT 'Full Markdown produced by automatic parsing.',
  `manual_text` longtext NOT NULL COMMENT 'Full Markdown from the latest authorized employee edit.',
  `edit_revision` int unsigned NOT NULL DEFAULT 0 COMMENT 'Optimistic revision of the manually edited document.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_requirement_parsing_document` (`workspace_id`,`document_id`),
  KEY `idx_requirement_parsing_claim` (`state`,`lease_until`,`id`),
  CONSTRAINT `fk_requirement_parsing_document` FOREIGN KEY (`workspace_id`,`document_id`)
    REFERENCES `veriq_requirement_documents` (`workspace_id`,`business_id`) ON DELETE CASCADE,
  CONSTRAINT `ck_requirement_parsing_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_requirement_parsing_state` CHECK (
    (`state` IN ('PENDING','RUNNING','SUCCEEDED','FAILED')) AND
    ((`state` = 'RUNNING' AND LENGTH(`lease_token`) > 0 AND `lease_until` > TIMESTAMP '1970-01-01 00:00:00') OR
     (`state` <> 'RUNNING' AND LENGTH(`lease_token`) = 0 AND `lease_until` = TIMESTAMP '1970-01-01 00:00:00')) AND
    ((`state` = 'FAILED') = (LENGTH(`error_code`) > 0))
  )
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Worker lease and automatic and edited documents for an immutable requirement revision.'
