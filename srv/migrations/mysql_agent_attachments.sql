CREATE TABLE `veriq_agent_attachments` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Attachment identifier.',
  `turn_id` bigint NOT NULL COMMENT 'Internal identifier of the owning conversation turn.',
  `position` int unsigned NOT NULL COMMENT 'Zero-based attachment position within the turn.',
  `name` varchar(200) NOT NULL COMMENT 'Original safe filename of the attachment.',
  `size_bytes` int unsigned NOT NULL COMMENT 'Length of the stored evidence in bytes.',
  `payload` longblob NOT NULL COMMENT 'Original bytes retained in shared database storage.',
  `sha256` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'SHA-256 digest of the original bytes.',
  `storage_backend` varchar(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'DB'
    COMMENT 'Durable storage state for the attachment.',
  `bucket` varchar(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT ''
    COMMENT 'Private S3 bucket when selected.',
  `object_key` varchar(512) NOT NULL DEFAULT '' COMMENT 'Private object key when S3 is selected.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_agent_attachments_business_id` (`business_id`),
  UNIQUE KEY `unq_agent_attachments_owner` (`turn_id`,`position`),
  KEY `idx_agent_attachments_backend` (`storage_backend`,`id`),
  CONSTRAINT `fk_agent_attachments_owner` FOREIGN KEY (`turn_id`)
    REFERENCES `veriq_agent_turns` (`id`) ON DELETE CASCADE,
  CONSTRAINT `ck_agent_attachments_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_agent_attachments_bytes` CHECK (
    (`size_bytes` between 1 and 10485760) AND
    (length(`sha256`) = 64 AND unhex(`sha256`) IS NOT NULL AND lower(`sha256`) = `sha256`) AND
    ((`storage_backend` = 'DB' AND length(`bucket`) = 0 AND length(`object_key`) = 0)
      OR (`storage_backend` IN ('PENDING','S3') AND length(`bucket`) > 0 AND length(`object_key`) > 0)) AND
    ((`storage_backend` = 'S3' AND octet_length(`payload`) = 0)
      OR (`storage_backend` IN ('DB','PENDING') AND `size_bytes` = octet_length(`payload`)
          AND `sha256` = sha2(`payload`,256)))
  )
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Original attachment for the owning agent record.'
