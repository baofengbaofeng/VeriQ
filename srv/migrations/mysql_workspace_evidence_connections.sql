CREATE TABLE `veriq_workspace_evidence_connections` (
  `id` bigint NOT NULL AUTO_INCREMENT COMMENT 'Internal auto-increment row identifier.',
  `business_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Public connection identifier.',
  `workspace_id` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Owning workspace identifier.',
  `name` varchar(200) NOT NULL COMMENT 'Display name of the configured connection.',
  `kind` varchar(16) NOT NULL COMMENT 'Connection transport or Git repository type.',
  `enabled` tinyint(1) NOT NULL DEFAULT '1' COMMENT 'Whether the source may be used by a background operation.',
  `revision` int unsigned NOT NULL DEFAULT '1' COMMENT 'Optimistic revision of the saved configuration.',
  `configuration` json NOT NULL COMMENT 'Destination and evidence selection without credential material.',
  `credential_version` varchar(45) CHARACTER SET ascii COLLATE ascii_bin NULL COMMENT 'Encryption binding version.',
  `key_id` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NULL COMMENT 'Encryption key version identifier.',
  `nonce` varbinary(12) NULL COMMENT 'Nonce for the encrypted workspace integration credential.',
  `ciphertext` blob NULL COMMENT 'Authenticated ciphertext of the integration credential.',
  `deleted` tinyint(1) NOT NULL DEFAULT '0' COMMENT 'Whether the row has been logically deleted.',
  `created_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that created the row.',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'UTC time when the row was created.',
  `updated_by` varchar(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'SYSTEM:UNATTRIBUTED' COMMENT
    'Trusted actor that last updated the row.',
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT
    'UTC time when the row was last updated.',
  PRIMARY KEY (`id`),
  UNIQUE KEY `unq_workspace_evidence_connections_business_id` (`business_id`),
  KEY `idx_workspace_evidence_connections_scope` (`workspace_id`,`kind`,`enabled`,`id`),
  CONSTRAINT `fk_workspace_evidence_connections_workspace` FOREIGN KEY (`workspace_id`)
    REFERENCES `veriq_workspaces` (`business_id`),
  CONSTRAINT `ck_workspace_evidence_connections_deleted` CHECK ((`deleted` in (0,1))),
  CONSTRAINT `ck_workspace_evidence_connections_enabled` CHECK ((`enabled` in (0,1))),
  CONSTRAINT `ck_workspace_evidence_connections_revision` CHECK ((`revision` > 0)),
  CONSTRAINT `ck_workspace_evidence_connections_kind` CHECK ((`kind` in ('LOCAL','ELK','SSH','GIT'))),
  CONSTRAINT `ck_workspace_evidence_connections_credential` CHECK (
    ((`credential_version` is null) and (`key_id` is null) and (`nonce` is null) and (`ciphertext` is null))
    or ((`credential_version` is not null) and (`key_id` is not null) and (`nonce` is not null)
    and (`ciphertext` is not null) and (octet_length(`nonce`) = 12) and (octet_length(`ciphertext`) > 16)))
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs
    COMMENT='Workspace-owned log and Git connection configurations.'
