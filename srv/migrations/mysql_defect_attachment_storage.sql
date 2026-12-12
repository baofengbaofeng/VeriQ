ALTER TABLE `veriq_defect_attachments`
  DROP CHECK `ck_defect_attachments_bytes`,
  ADD COLUMN `sha256` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT (sha2(`payload`,256))
    COMMENT 'SHA-256 digest of the original bytes.' AFTER `payload`,
  ADD COLUMN `storage_backend` varchar(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'DB'
    COMMENT 'Durable storage state for the attachment.' AFTER `sha256`,
  ADD COLUMN `bucket` varchar(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT ''
    COMMENT 'Private S3 bucket when selected.' AFTER `storage_backend`,
  ADD COLUMN `object_key` varchar(512) NOT NULL DEFAULT ''
    COMMENT 'Private object key when S3 is selected.' AFTER `bucket`,
  ADD KEY `idx_defect_attachments_backend` (`storage_backend`,`id`),
  ADD CONSTRAINT `ck_defect_attachments_bytes` CHECK (
    (`size_bytes` between 1 and 10485760) AND
    (length(`sha256`) = 64 AND unhex(`sha256`) IS NOT NULL AND lower(`sha256`) = `sha256`) AND
    ((`storage_backend` = 'DB' AND length(`bucket`) = 0 AND length(`object_key`) = 0)
      OR (`storage_backend` IN ('PENDING','S3') AND length(`bucket`) > 0 AND length(`object_key`) > 0)) AND
    ((`storage_backend` = 'S3' AND octet_length(`payload`) = 0)
      OR (`storage_backend` IN ('DB','PENDING') AND `size_bytes` = octet_length(`payload`)
          AND `sha256` = sha2(`payload`,256)))
  )
