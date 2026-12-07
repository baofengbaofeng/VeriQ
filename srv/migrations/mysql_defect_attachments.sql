CREATE TABLE `veriq_defect_attachments` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Attachment identifier.',
  `defect_id` bigint NOT NULL COMMENT 'Internal identifier of the owning test defect.',
  `name` varchar(200) NOT NULL COMMENT 'Original safe filename of the attachment.',
  `size_bytes` int unsigned NOT NULL COMMENT 'Length of the stored evidence in bytes.',
  `payload` mediumblob NOT NULL COMMENT 'Original test evidence bytes.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_defect_attachments_business_id` (`business_id`),
  KEY `idx_defect_attachments_defect` (`defect_id`),
  CONSTRAINT `fk_defect_attachments_defect` FOREIGN KEY (`defect_id`)
    REFERENCES `veriq_test_defects` (`id`) ON DELETE CASCADE,
  CONSTRAINT `ck_defect_attachments_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_defect_attachments_bytes` CHECK (
    (`size_bytes` between 1 and 10485760) AND (`size_bytes` = octet_length(`payload`))
  )
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Private attachment bytes tied to a single test defect.'
