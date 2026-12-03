CREATE TRIGGER `trg_agent_default_providers_bi` BEFORE INSERT ON `veriq_agent_default_providers` FOR EACH ROW BEGIN
  IF NOT EXISTS (SELECT 1 FROM `veriq_agent_settings` p WHERE p.id = NEW.source_row_id AND
  p.`has_default_provider_id` = 1 AND CAST(p.`default_provider_id` AS BINARY) <=> CAST(NEW.`default_provider_id` AS
  BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_agent_default_providers_bu` BEFORE UPDATE ON `veriq_agent_default_providers` FOR EACH ROW BEGIN
  IF NOT (CAST(OLD.`source_row_id` AS BINARY) <=> CAST(NEW.`source_row_id` AS BINARY) AND
  CAST(OLD.`default_provider_id` AS BINARY) <=> CAST(NEW.`default_provider_id` AS BINARY)) OR NOT EXISTS (SELECT 1
  FROM `veriq_agent_settings` p WHERE p.id = NEW.source_row_id AND p.`has_default_provider_id` = 1 AND
  CAST(p.`default_provider_id` AS BINARY) <=> CAST(NEW.`default_provider_id` AS BINARY) FOR SHARE) THEN SIGNAL
  SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_agent_default_providers_bd` BEFORE DELETE ON `veriq_agent_default_providers` FOR EACH ROW BEGIN
  IF EXISTS (SELECT 1 FROM `veriq_agent_settings` p WHERE p.id = OLD.source_row_id AND p.`has_default_provider_id` =
  1 AND CAST(p.`default_provider_id` AS BINARY) <=> CAST(OLD.`default_provider_id` AS BINARY) FOR SHARE) THEN SIGNAL
  SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_agent_selected_providers_bi` BEFORE INSERT ON `veriq_agent_selected_providers` FOR EACH ROW
  BEGIN IF NOT EXISTS (SELECT 1 FROM `veriq_agent_settings` p WHERE p.id = NEW.source_row_id AND
  p.`has_agent_provider_id` = 1 AND CAST(p.`agent_provider_id` AS BINARY) <=> CAST(NEW.`agent_provider_id` AS
  BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_agent_selected_providers_bu` BEFORE UPDATE ON `veriq_agent_selected_providers` FOR EACH ROW
  BEGIN IF NOT (CAST(OLD.`source_row_id` AS BINARY) <=> CAST(NEW.`source_row_id` AS BINARY) AND
  CAST(OLD.`agent_provider_id` AS BINARY) <=> CAST(NEW.`agent_provider_id` AS BINARY)) OR NOT EXISTS (SELECT 1 FROM
  `veriq_agent_settings` p WHERE p.id = NEW.source_row_id AND p.`has_agent_provider_id` = 1 AND
  CAST(p.`agent_provider_id` AS BINARY) <=> CAST(NEW.`agent_provider_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE
  '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_agent_selected_providers_bd` BEFORE DELETE ON `veriq_agent_selected_providers` FOR EACH ROW
  BEGIN IF EXISTS (SELECT 1 FROM `veriq_agent_settings` p WHERE p.id = OLD.source_row_id AND
  p.`has_agent_provider_id` = 1 AND CAST(p.`agent_provider_id` AS BINARY) <=> CAST(OLD.`agent_provider_id` AS
  BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_agent_settings_relations_ai` AFTER INSERT ON `veriq_agent_settings` FOR EACH ROW BEGIN IF
  NEW.`has_default_provider_id` = 1 THEN INSERT INTO `veriq_agent_default_providers` (`source_row_id`,
  `default_provider_id`, `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id,
  NEW.`default_provider_id`, NEW.created_at, NEW.updated_at, NEW.created_by, NEW.updated_by); END IF; IF
  NEW.`has_agent_provider_id` = 1 THEN INSERT INTO `veriq_agent_selected_providers` (`source_row_id`,
  `agent_provider_id`, `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id,
  NEW.`agent_provider_id`, NEW.created_at, NEW.updated_at, NEW.created_by, NEW.updated_by); END IF; END

CREATE TRIGGER `trg_agent_settings_relations_au` AFTER UPDATE ON `veriq_agent_settings` FOR EACH ROW BEGIN IF
  OLD.`has_agent_provider_id`=1 AND (NEW.`has_agent_provider_id`=0 OR NOT (CAST(OLD.`agent_provider_id` AS BINARY)
  <=> CAST(NEW.`agent_provider_id` AS BINARY))) THEN DELETE FROM `veriq_agent_selected_providers` WHERE
  source_row_id=OLD.id; END IF; IF OLD.`has_default_provider_id`=1 AND (NEW.`has_default_provider_id`=0 OR NOT
  (CAST(OLD.`default_provider_id` AS BINARY) <=> CAST(NEW.`default_provider_id` AS BINARY))) THEN DELETE FROM
  `veriq_agent_default_providers` WHERE source_row_id=OLD.id; END IF; IF NEW.`has_default_provider_id`=1 AND
  (OLD.`has_default_provider_id`=0 OR NOT (CAST(OLD.`default_provider_id` AS BINARY) <=>
  CAST(NEW.`default_provider_id` AS BINARY))) THEN INSERT INTO `veriq_agent_default_providers` (`source_row_id`,
  `default_provider_id`, `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id,
  NEW.`default_provider_id`, NEW.updated_at, NEW.updated_at, NEW.updated_by, NEW.updated_by); END IF; IF
  NEW.`has_agent_provider_id`=1 AND (OLD.`has_agent_provider_id`=0 OR NOT (CAST(OLD.`agent_provider_id` AS BINARY)
  <=> CAST(NEW.`agent_provider_id` AS BINARY))) THEN INSERT INTO `veriq_agent_selected_providers` (`source_row_id`,
  `agent_provider_id`, `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id,
  NEW.`agent_provider_id`, NEW.updated_at, NEW.updated_at, NEW.updated_by, NEW.updated_by); END IF; END

CREATE TRIGGER `trg_agent_turn_providers_bi` BEFORE INSERT ON `veriq_agent_turn_providers` FOR EACH ROW BEGIN IF NOT
  EXISTS (SELECT 1 FROM `veriq_agent_turns` p WHERE p.id = NEW.source_row_id AND p.`has_provider_id` = 1 AND
  CAST(p.`provider_revision` AS BINARY) <=> CAST(NEW.`provider_revision` AS BINARY) AND CAST(p.`provider_id` AS
  BINARY) <=> CAST(NEW.`provider_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_agent_turn_providers_bu` BEFORE UPDATE ON `veriq_agent_turn_providers` FOR EACH ROW BEGIN IF NOT
  (CAST(OLD.`source_row_id` AS BINARY) <=> CAST(NEW.`source_row_id` AS BINARY) AND CAST(OLD.`provider_revision` AS
  BINARY) <=> CAST(NEW.`provider_revision` AS BINARY) AND CAST(OLD.`provider_id` AS BINARY) <=>
  CAST(NEW.`provider_id` AS BINARY)) OR NOT EXISTS (SELECT 1 FROM `veriq_agent_turns` p WHERE p.id =
  NEW.source_row_id AND p.`has_provider_id` = 1 AND CAST(p.`provider_revision` AS BINARY) <=>
  CAST(NEW.`provider_revision` AS BINARY) AND CAST(p.`provider_id` AS BINARY) <=> CAST(NEW.`provider_id` AS BINARY)
  FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_agent_turn_providers_bd` BEFORE DELETE ON `veriq_agent_turn_providers` FOR EACH ROW BEGIN IF
  EXISTS (SELECT 1 FROM `veriq_agent_turns` p WHERE p.id = OLD.source_row_id AND p.`has_provider_id` = 1 AND
  CAST(p.`provider_revision` AS BINARY) <=> CAST(OLD.`provider_revision` AS BINARY) AND CAST(p.`provider_id` AS
  BINARY) <=> CAST(OLD.`provider_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_agent_turn_runs_bi` BEFORE INSERT ON `veriq_agent_turn_runs` FOR EACH ROW BEGIN IF NOT EXISTS
  (SELECT 1 FROM `veriq_agent_turns` p WHERE p.id = NEW.source_row_id AND p.`has_related_run_id` = 1 AND
  CAST(p.`related_run_id` AS BINARY) <=> CAST(NEW.`related_run_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE
  '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_agent_turn_runs_bu` BEFORE UPDATE ON `veriq_agent_turn_runs` FOR EACH ROW BEGIN IF NOT
  (CAST(OLD.`source_row_id` AS BINARY) <=> CAST(NEW.`source_row_id` AS BINARY) AND CAST(OLD.`related_run_id` AS
  BINARY) <=> CAST(NEW.`related_run_id` AS BINARY)) OR NOT EXISTS (SELECT 1 FROM `veriq_agent_turns` p WHERE p.id =
  NEW.source_row_id AND p.`has_related_run_id` = 1 AND CAST(p.`related_run_id` AS BINARY) <=>
  CAST(NEW.`related_run_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_agent_turn_runs_bd` BEFORE DELETE ON `veriq_agent_turn_runs` FOR EACH ROW BEGIN IF EXISTS
  (SELECT 1 FROM `veriq_agent_turns` p WHERE p.id = OLD.source_row_id AND p.`has_related_run_id` = 1 AND
  CAST(p.`related_run_id` AS BINARY) <=> CAST(OLD.`related_run_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE
  '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_agent_turns_relations_ai` AFTER INSERT ON `veriq_agent_turns` FOR EACH ROW BEGIN IF
  NEW.`has_provider_id` = 1 THEN INSERT INTO `veriq_agent_turn_providers` (`source_row_id`, `provider_revision`,
  `provider_id`, `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id, NEW.`provider_revision`,
  NEW.`provider_id`, NEW.created_at, NEW.updated_at, NEW.created_by, NEW.updated_by); END IF; IF
  NEW.`has_related_run_id` = 1 THEN INSERT INTO `veriq_agent_turn_runs` (`source_row_id`, `related_run_id`,
  `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id, NEW.`related_run_id`, NEW.created_at,
  NEW.updated_at, NEW.created_by, NEW.updated_by); END IF; END

CREATE TRIGGER `trg_agent_turns_relations_au` AFTER UPDATE ON `veriq_agent_turns` FOR EACH ROW BEGIN IF
  OLD.`has_related_run_id`=1 AND (NEW.`has_related_run_id`=0 OR NOT (CAST(OLD.`related_run_id` AS BINARY) <=>
  CAST(NEW.`related_run_id` AS BINARY))) THEN DELETE FROM `veriq_agent_turn_runs` WHERE source_row_id=OLD.id; END
  IF; IF OLD.`has_provider_id`=1 AND (NEW.`has_provider_id`=0 OR NOT (CAST(OLD.`provider_revision` AS BINARY) <=>
  CAST(NEW.`provider_revision` AS BINARY)) OR NOT (CAST(OLD.`provider_id` AS BINARY) <=> CAST(NEW.`provider_id` AS
  BINARY))) THEN DELETE FROM `veriq_agent_turn_providers` WHERE source_row_id=OLD.id; END IF; IF
  NEW.`has_provider_id`=1 AND (OLD.`has_provider_id`=0 OR NOT (CAST(OLD.`provider_revision` AS BINARY) <=>
  CAST(NEW.`provider_revision` AS BINARY)) OR NOT (CAST(OLD.`provider_id` AS BINARY) <=> CAST(NEW.`provider_id` AS
  BINARY))) THEN INSERT INTO `veriq_agent_turn_providers` (`source_row_id`, `provider_revision`, `provider_id`,
  `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id, NEW.`provider_revision`,
  NEW.`provider_id`, NEW.updated_at, NEW.updated_at, NEW.updated_by, NEW.updated_by); END IF; IF
  NEW.`has_related_run_id`=1 AND (OLD.`has_related_run_id`=0 OR NOT (CAST(OLD.`related_run_id` AS BINARY) <=>
  CAST(NEW.`related_run_id` AS BINARY))) THEN INSERT INTO `veriq_agent_turn_runs` (`source_row_id`,
  `related_run_id`, `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id, NEW.`related_run_id`,
  NEW.updated_at, NEW.updated_at, NEW.updated_by, NEW.updated_by); END IF; END

CREATE TRIGGER `trg_artifact_publications_relations_ai` AFTER INSERT ON `veriq_artifact_publications` FOR EACH ROW
  BEGIN IF NEW.`has_upload_id` = 1 THEN INSERT INTO `veriq_publication_attempt_uploads` (`source_row_id`,
  `upload_id`, `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id, NEW.`upload_id`,
  NEW.created_at, NEW.updated_at, NEW.created_by, NEW.updated_by); END IF; IF NEW.`has_offline_upload_id` = 1 THEN
  INSERT INTO `veriq_publication_offline_uploads` (`source_row_id`, `workspace_id`, `offline_upload_id`,
  `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id, NEW.`workspace_id`,
  NEW.`offline_upload_id`, NEW.created_at, NEW.updated_at, NEW.created_by, NEW.updated_by); END IF; END

CREATE TRIGGER `trg_artifact_publications_relations_au` AFTER UPDATE ON `veriq_artifact_publications` FOR EACH ROW
  BEGIN IF OLD.`has_offline_upload_id`=1 AND (NEW.`has_offline_upload_id`=0 OR NOT (CAST(OLD.`workspace_id` AS
  BINARY) <=> CAST(NEW.`workspace_id` AS BINARY)) OR NOT (CAST(OLD.`offline_upload_id` AS BINARY) <=>
  CAST(NEW.`offline_upload_id` AS BINARY))) THEN DELETE FROM `veriq_publication_offline_uploads` WHERE
  source_row_id=OLD.id; END IF; IF OLD.`has_upload_id`=1 AND (NEW.`has_upload_id`=0 OR NOT (CAST(OLD.`upload_id` AS
  BINARY) <=> CAST(NEW.`upload_id` AS BINARY))) THEN DELETE FROM `veriq_publication_attempt_uploads` WHERE
  source_row_id=OLD.id; END IF; IF NEW.`has_upload_id`=1 AND (OLD.`has_upload_id`=0 OR NOT (CAST(OLD.`upload_id` AS
  BINARY) <=> CAST(NEW.`upload_id` AS BINARY))) THEN INSERT INTO `veriq_publication_attempt_uploads`
  (`source_row_id`, `upload_id`, `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id,
  NEW.`upload_id`, NEW.updated_at, NEW.updated_at, NEW.updated_by, NEW.updated_by); END IF; IF
  NEW.`has_offline_upload_id`=1 AND (OLD.`has_offline_upload_id`=0 OR NOT (CAST(OLD.`workspace_id` AS BINARY) <=>
  CAST(NEW.`workspace_id` AS BINARY)) OR NOT (CAST(OLD.`offline_upload_id` AS BINARY) <=>
  CAST(NEW.`offline_upload_id` AS BINARY))) THEN INSERT INTO `veriq_publication_offline_uploads` (`source_row_id`,
  `workspace_id`, `offline_upload_id`, `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id,
  NEW.`workspace_id`, NEW.`offline_upload_id`, NEW.updated_at, NEW.updated_at, NEW.updated_by, NEW.updated_by); END
  IF; END

CREATE TRIGGER `trg_audit_logs_relations_ai` AFTER INSERT ON `veriq_audit_logs` FOR EACH ROW BEGIN IF
  NEW.`has_workspace_id` = 1 THEN INSERT INTO `veriq_audit_workspaces` (`source_row_id`, `workspace_id`,
  `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id, NEW.`workspace_id`, NEW.created_at,
  NEW.updated_at, NEW.created_by, NEW.updated_by); END IF; END

CREATE TRIGGER `trg_audit_logs_relations_au` AFTER UPDATE ON `veriq_audit_logs` FOR EACH ROW BEGIN IF
  OLD.`has_workspace_id`=1 AND (NEW.`has_workspace_id`=0 OR NOT (CAST(OLD.`workspace_id` AS BINARY) <=>
  CAST(NEW.`workspace_id` AS BINARY))) THEN DELETE FROM `veriq_audit_workspaces` WHERE source_row_id=OLD.id; END IF;
  IF NEW.`has_workspace_id`=1 AND (OLD.`has_workspace_id`=0 OR NOT (CAST(OLD.`workspace_id` AS BINARY) <=>
  CAST(NEW.`workspace_id` AS BINARY))) THEN INSERT INTO `veriq_audit_workspaces` (`source_row_id`, `workspace_id`,
  `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id, NEW.`workspace_id`, NEW.updated_at,
  NEW.updated_at, NEW.updated_by, NEW.updated_by); END IF; END

CREATE TRIGGER `trg_audit_workspaces_bi` BEFORE INSERT ON `veriq_audit_workspaces` FOR EACH ROW BEGIN IF NOT EXISTS
  (SELECT 1 FROM `veriq_audit_logs` p WHERE p.id = NEW.source_row_id AND p.`has_workspace_id` = 1 AND
  CAST(p.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000'
  SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_audit_workspaces_bu` BEFORE UPDATE ON `veriq_audit_workspaces` FOR EACH ROW BEGIN IF NOT
  (CAST(OLD.`source_row_id` AS BINARY) <=> CAST(NEW.`source_row_id` AS BINARY) AND CAST(OLD.`workspace_id` AS
  BINARY) <=> CAST(NEW.`workspace_id` AS BINARY)) OR NOT EXISTS (SELECT 1 FROM `veriq_audit_logs` p WHERE p.id =
  NEW.source_row_id AND p.`has_workspace_id` = 1 AND CAST(p.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS
  BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_audit_workspaces_bd` BEFORE DELETE ON `veriq_audit_workspaces` FOR EACH ROW BEGIN IF EXISTS
  (SELECT 1 FROM `veriq_audit_logs` p WHERE p.id = OLD.source_row_id AND p.`has_workspace_id` = 1 AND
  CAST(p.`workspace_id` AS BINARY) <=> CAST(OLD.`workspace_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000'
  SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_bundle_exports_relations_ai` AFTER INSERT ON `veriq_bundle_exports` FOR EACH ROW BEGIN IF
  NEW.`has_bundle_id` = 1 THEN INSERT INTO `veriq_export_bundles` (`source_row_id`, `bundle_id`, `created_at`,
  `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id, NEW.`bundle_id`, NEW.created_at, NEW.updated_at,
  NEW.created_by, NEW.updated_by); END IF; END

CREATE TRIGGER `trg_bundle_exports_relations_au` AFTER UPDATE ON `veriq_bundle_exports` FOR EACH ROW BEGIN IF
  OLD.`has_bundle_id`=1 AND (NEW.`has_bundle_id`=0 OR NOT (CAST(OLD.`bundle_id` AS BINARY) <=> CAST(NEW.`bundle_id`
  AS BINARY))) THEN DELETE FROM `veriq_export_bundles` WHERE source_row_id=OLD.id; END IF; IF NEW.`has_bundle_id`=1
  AND (OLD.`has_bundle_id`=0 OR NOT (CAST(OLD.`bundle_id` AS BINARY) <=> CAST(NEW.`bundle_id` AS BINARY))) THEN
  INSERT INTO `veriq_export_bundles` (`source_row_id`, `bundle_id`, `created_at`, `updated_at`, `created_by`,
  `updated_by`) VALUES (NEW.id, NEW.`bundle_id`, NEW.updated_at, NEW.updated_at, NEW.updated_by, NEW.updated_by);
  END IF; END

CREATE TRIGGER `trg_case_executions_relations_ai` AFTER INSERT ON `veriq_case_executions` FOR EACH ROW BEGIN IF
  NEW.`has_published_case_version_id` = 1 THEN INSERT INTO `veriq_case_published_sources` (`source_row_id`,
  `workspace_id`, `published_case_version_id`, `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES
  (NEW.id, NEW.`workspace_id`, NEW.`published_case_version_id`, NEW.created_at, NEW.updated_at, NEW.created_by,
  NEW.updated_by); END IF; END

CREATE TRIGGER `trg_case_executions_relations_au` AFTER UPDATE ON `veriq_case_executions` FOR EACH ROW BEGIN IF
  OLD.`has_published_case_version_id`=1 AND (NEW.`has_published_case_version_id`=0 OR NOT (CAST(OLD.`workspace_id`
  AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY)) OR NOT (CAST(OLD.`published_case_version_id` AS BINARY) <=>
  CAST(NEW.`published_case_version_id` AS BINARY))) THEN DELETE FROM `veriq_case_published_sources` WHERE
  source_row_id=OLD.id; END IF; IF NEW.`has_published_case_version_id`=1 AND (OLD.`has_published_case_version_id`=0
  OR NOT (CAST(OLD.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY)) OR NOT
  (CAST(OLD.`published_case_version_id` AS BINARY) <=> CAST(NEW.`published_case_version_id` AS BINARY))) THEN INSERT
  INTO `veriq_case_published_sources` (`source_row_id`, `workspace_id`, `published_case_version_id`, `created_at`,
  `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id, NEW.`workspace_id`, NEW.`published_case_version_id`,
  NEW.updated_at, NEW.updated_at, NEW.updated_by, NEW.updated_by); END IF; END

CREATE TRIGGER `trg_case_published_sources_bi` BEFORE INSERT ON `veriq_case_published_sources` FOR EACH ROW BEGIN IF
  NOT EXISTS (SELECT 1 FROM `veriq_case_executions` p WHERE p.id = NEW.source_row_id AND
  p.`has_published_case_version_id` = 1 AND CAST(p.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY)
  AND CAST(p.`published_case_version_id` AS BINARY) <=> CAST(NEW.`published_case_version_id` AS BINARY) FOR SHARE)
  THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_case_published_sources_bu` BEFORE UPDATE ON `veriq_case_published_sources` FOR EACH ROW BEGIN IF
  NOT (CAST(OLD.`source_row_id` AS BINARY) <=> CAST(NEW.`source_row_id` AS BINARY) AND CAST(OLD.`workspace_id` AS
  BINARY) <=> CAST(NEW.`workspace_id` AS BINARY) AND CAST(OLD.`published_case_version_id` AS BINARY) <=>
  CAST(NEW.`published_case_version_id` AS BINARY)) OR NOT EXISTS (SELECT 1 FROM `veriq_case_executions` p WHERE p.id
  = NEW.source_row_id AND p.`has_published_case_version_id` = 1 AND CAST(p.`workspace_id` AS BINARY) <=>
  CAST(NEW.`workspace_id` AS BINARY) AND CAST(p.`published_case_version_id` AS BINARY) <=>
  CAST(NEW.`published_case_version_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_case_published_sources_bd` BEFORE DELETE ON `veriq_case_published_sources` FOR EACH ROW BEGIN IF
  EXISTS (SELECT 1 FROM `veriq_case_executions` p WHERE p.id = OLD.source_row_id AND
  p.`has_published_case_version_id` = 1 AND CAST(p.`workspace_id` AS BINARY) <=> CAST(OLD.`workspace_id` AS BINARY)
  AND CAST(p.`published_case_version_id` AS BINARY) <=> CAST(OLD.`published_case_version_id` AS BINARY) FOR SHARE)
  THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_claim_attempts_bi` BEFORE INSERT ON `veriq_claim_attempts` FOR EACH ROW BEGIN IF NOT EXISTS
  (SELECT 1 FROM `veriq_claim_receipts` p WHERE p.id = NEW.source_row_id AND p.`has_attempt_id` = 1 AND
  CAST(p.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY) AND CAST(p.`attempt_id` AS BINARY) <=>
  CAST(NEW.`attempt_id` AS BINARY) AND CAST(p.`runtime_id` AS BINARY) <=> CAST(NEW.`runtime_id` AS BINARY) FOR
  SHARE) THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_claim_attempts_bu` BEFORE UPDATE ON `veriq_claim_attempts` FOR EACH ROW BEGIN IF NOT
  (CAST(OLD.`source_row_id` AS BINARY) <=> CAST(NEW.`source_row_id` AS BINARY) AND CAST(OLD.`workspace_id` AS
  BINARY) <=> CAST(NEW.`workspace_id` AS BINARY) AND CAST(OLD.`attempt_id` AS BINARY) <=> CAST(NEW.`attempt_id` AS
  BINARY) AND CAST(OLD.`runtime_id` AS BINARY) <=> CAST(NEW.`runtime_id` AS BINARY)) OR NOT EXISTS (SELECT 1 FROM
  `veriq_claim_receipts` p WHERE p.id = NEW.source_row_id AND p.`has_attempt_id` = 1 AND CAST(p.`workspace_id` AS
  BINARY) <=> CAST(NEW.`workspace_id` AS BINARY) AND CAST(p.`attempt_id` AS BINARY) <=> CAST(NEW.`attempt_id` AS
  BINARY) AND CAST(p.`runtime_id` AS BINARY) <=> CAST(NEW.`runtime_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE
  '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_claim_attempts_bd` BEFORE DELETE ON `veriq_claim_attempts` FOR EACH ROW BEGIN IF EXISTS (SELECT
  1 FROM `veriq_claim_receipts` p WHERE p.id = OLD.source_row_id AND p.`has_attempt_id` = 1 AND
  CAST(p.`workspace_id` AS BINARY) <=> CAST(OLD.`workspace_id` AS BINARY) AND CAST(p.`attempt_id` AS BINARY) <=>
  CAST(OLD.`attempt_id` AS BINARY) AND CAST(p.`runtime_id` AS BINARY) <=> CAST(OLD.`runtime_id` AS BINARY) FOR
  SHARE) THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_claim_receipts_relations_ai` AFTER INSERT ON `veriq_claim_receipts` FOR EACH ROW BEGIN IF
  NEW.`has_attempt_id` = 1 THEN INSERT INTO `veriq_claim_attempts` (`source_row_id`, `workspace_id`, `attempt_id`,
  `runtime_id`, `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id, NEW.`workspace_id`,
  NEW.`attempt_id`, NEW.`runtime_id`, NEW.created_at, NEW.updated_at, NEW.created_by, NEW.updated_by); END IF; END

CREATE TRIGGER `trg_claim_receipts_relations_au` AFTER UPDATE ON `veriq_claim_receipts` FOR EACH ROW BEGIN IF
  OLD.`has_attempt_id`=1 AND (NEW.`has_attempt_id`=0 OR NOT (CAST(OLD.`workspace_id` AS BINARY) <=>
  CAST(NEW.`workspace_id` AS BINARY)) OR NOT (CAST(OLD.`attempt_id` AS BINARY) <=> CAST(NEW.`attempt_id` AS BINARY))
  OR NOT (CAST(OLD.`runtime_id` AS BINARY) <=> CAST(NEW.`runtime_id` AS BINARY))) THEN DELETE FROM
  `veriq_claim_attempts` WHERE source_row_id=OLD.id; END IF; IF NEW.`has_attempt_id`=1 AND (OLD.`has_attempt_id`=0
  OR NOT (CAST(OLD.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY)) OR NOT (CAST(OLD.`attempt_id`
  AS BINARY) <=> CAST(NEW.`attempt_id` AS BINARY)) OR NOT (CAST(OLD.`runtime_id` AS BINARY) <=>
  CAST(NEW.`runtime_id` AS BINARY))) THEN INSERT INTO `veriq_claim_attempts` (`source_row_id`, `workspace_id`,
  `attempt_id`, `runtime_id`, `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id,
  NEW.`workspace_id`, NEW.`attempt_id`, NEW.`runtime_id`, NEW.updated_at, NEW.updated_at, NEW.updated_by,
  NEW.updated_by); END IF; END

CREATE TRIGGER `trg_enrollment_runtimes_bi` BEFORE INSERT ON `veriq_enrollment_runtimes` FOR EACH ROW BEGIN IF NOT
  EXISTS (SELECT 1 FROM `veriq_runtime_enrollments` p WHERE p.id = NEW.source_row_id AND p.`has_runtime_id` = 1 AND
  CAST(p.`runtime_id` AS BINARY) <=> CAST(NEW.`runtime_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_enrollment_runtimes_bu` BEFORE UPDATE ON `veriq_enrollment_runtimes` FOR EACH ROW BEGIN IF NOT
  (CAST(OLD.`source_row_id` AS BINARY) <=> CAST(NEW.`source_row_id` AS BINARY) AND CAST(OLD.`runtime_id` AS BINARY)
  <=> CAST(NEW.`runtime_id` AS BINARY)) OR NOT EXISTS (SELECT 1 FROM `veriq_runtime_enrollments` p WHERE p.id =
  NEW.source_row_id AND p.`has_runtime_id` = 1 AND CAST(p.`runtime_id` AS BINARY) <=> CAST(NEW.`runtime_id` AS
  BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_enrollment_runtimes_bd` BEFORE DELETE ON `veriq_enrollment_runtimes` FOR EACH ROW BEGIN IF
  EXISTS (SELECT 1 FROM `veriq_runtime_enrollments` p WHERE p.id = OLD.source_row_id AND p.`has_runtime_id` = 1 AND
  CAST(p.`runtime_id` AS BINARY) <=> CAST(OLD.`runtime_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_export_bundles_bi` BEFORE INSERT ON `veriq_export_bundles` FOR EACH ROW BEGIN IF NOT EXISTS
  (SELECT 1 FROM `veriq_bundle_exports` p WHERE p.id = NEW.source_row_id AND p.`has_bundle_id` = 1 AND
  CAST(p.`bundle_id` AS BINARY) <=> CAST(NEW.`bundle_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_export_bundles_bu` BEFORE UPDATE ON `veriq_export_bundles` FOR EACH ROW BEGIN IF NOT
  (CAST(OLD.`source_row_id` AS BINARY) <=> CAST(NEW.`source_row_id` AS BINARY) AND CAST(OLD.`bundle_id` AS BINARY)
  <=> CAST(NEW.`bundle_id` AS BINARY)) OR NOT EXISTS (SELECT 1 FROM `veriq_bundle_exports` p WHERE p.id =
  NEW.source_row_id AND p.`has_bundle_id` = 1 AND CAST(p.`bundle_id` AS BINARY) <=> CAST(NEW.`bundle_id` AS BINARY)
  FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_export_bundles_bd` BEFORE DELETE ON `veriq_export_bundles` FOR EACH ROW BEGIN IF EXISTS (SELECT
  1 FROM `veriq_bundle_exports` p WHERE p.id = OLD.source_row_id AND p.`has_bundle_id` = 1 AND CAST(p.`bundle_id` AS
  BINARY) <=> CAST(OLD.`bundle_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_job_active_attempts_bi` BEFORE INSERT ON `veriq_job_active_attempts` FOR EACH ROW BEGIN IF NOT
  EXISTS (SELECT 1 FROM `veriq_jobs` p WHERE p.id = NEW.source_row_id AND p.`has_active_attempt_id` = 1 AND
  CAST(p.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY) AND CAST(p.`business_id` AS BINARY) <=>
  CAST(NEW.`business_id` AS BINARY) AND CAST(p.`active_attempt_id` AS BINARY) <=> CAST(NEW.`active_attempt_id` AS
  BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_job_active_attempts_bu` BEFORE UPDATE ON `veriq_job_active_attempts` FOR EACH ROW BEGIN IF NOT
  (CAST(OLD.`source_row_id` AS BINARY) <=> CAST(NEW.`source_row_id` AS BINARY) AND CAST(OLD.`workspace_id` AS
  BINARY) <=> CAST(NEW.`workspace_id` AS BINARY) AND CAST(OLD.`business_id` AS BINARY) <=> CAST(NEW.`business_id` AS
  BINARY) AND CAST(OLD.`active_attempt_id` AS BINARY) <=> CAST(NEW.`active_attempt_id` AS BINARY)) OR NOT EXISTS
  (SELECT 1 FROM `veriq_jobs` p WHERE p.id = NEW.source_row_id AND p.`has_active_attempt_id` = 1 AND
  CAST(p.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY) AND CAST(p.`business_id` AS BINARY) <=>
  CAST(NEW.`business_id` AS BINARY) AND CAST(p.`active_attempt_id` AS BINARY) <=> CAST(NEW.`active_attempt_id` AS
  BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_job_active_attempts_bd` BEFORE DELETE ON `veriq_job_active_attempts` FOR EACH ROW BEGIN IF
  EXISTS (SELECT 1 FROM `veriq_jobs` p WHERE p.id = OLD.source_row_id AND p.`has_active_attempt_id` = 1 AND
  CAST(p.`workspace_id` AS BINARY) <=> CAST(OLD.`workspace_id` AS BINARY) AND CAST(p.`business_id` AS BINARY) <=>
  CAST(OLD.`business_id` AS BINARY) AND CAST(p.`active_attempt_id` AS BINARY) <=> CAST(OLD.`active_attempt_id` AS
  BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_job_maintenance_receipts_bi` BEFORE INSERT ON `veriq_job_maintenance_receipts` FOR EACH ROW
  BEGIN IF NOT EXISTS (SELECT 1 FROM `veriq_jobs` p WHERE p.id = NEW.source_row_id AND p.`has_maintenance_id` = 1
  AND CAST(p.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY) AND CAST(p.`maintenance_id` AS BINARY)
  <=> CAST(NEW.`maintenance_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_job_maintenance_receipts_bu` BEFORE UPDATE ON `veriq_job_maintenance_receipts` FOR EACH ROW
  BEGIN IF NOT (CAST(OLD.`source_row_id` AS BINARY) <=> CAST(NEW.`source_row_id` AS BINARY) AND
  CAST(OLD.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY) AND CAST(OLD.`maintenance_id` AS BINARY)
  <=> CAST(NEW.`maintenance_id` AS BINARY)) OR NOT EXISTS (SELECT 1 FROM `veriq_jobs` p WHERE p.id =
  NEW.source_row_id AND p.`has_maintenance_id` = 1 AND CAST(p.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id`
  AS BINARY) AND CAST(p.`maintenance_id` AS BINARY) <=> CAST(NEW.`maintenance_id` AS BINARY) FOR SHARE) THEN SIGNAL
  SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_job_maintenance_receipts_bd` BEFORE DELETE ON `veriq_job_maintenance_receipts` FOR EACH ROW
  BEGIN IF EXISTS (SELECT 1 FROM `veriq_jobs` p WHERE p.id = OLD.source_row_id AND p.`has_maintenance_id` = 1 AND
  CAST(p.`workspace_id` AS BINARY) <=> CAST(OLD.`workspace_id` AS BINARY) AND CAST(p.`maintenance_id` AS BINARY) <=>
  CAST(OLD.`maintenance_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_job_origin_attempts_bi` BEFORE INSERT ON `veriq_job_origin_attempts` FOR EACH ROW BEGIN IF NOT
  EXISTS (SELECT 1 FROM `veriq_jobs` p WHERE p.id = NEW.source_row_id AND p.`has_origin_attempt_id` = 1 AND
  CAST(p.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY) AND CAST(p.`origin_attempt_id` AS BINARY)
  <=> CAST(NEW.`origin_attempt_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_job_origin_attempts_bu` BEFORE UPDATE ON `veriq_job_origin_attempts` FOR EACH ROW BEGIN IF NOT
  (CAST(OLD.`source_row_id` AS BINARY) <=> CAST(NEW.`source_row_id` AS BINARY) AND CAST(OLD.`workspace_id` AS
  BINARY) <=> CAST(NEW.`workspace_id` AS BINARY) AND CAST(OLD.`origin_attempt_id` AS BINARY) <=>
  CAST(NEW.`origin_attempt_id` AS BINARY)) OR NOT EXISTS (SELECT 1 FROM `veriq_jobs` p WHERE p.id =
  NEW.source_row_id AND p.`has_origin_attempt_id` = 1 AND CAST(p.`workspace_id` AS BINARY) <=>
  CAST(NEW.`workspace_id` AS BINARY) AND CAST(p.`origin_attempt_id` AS BINARY) <=> CAST(NEW.`origin_attempt_id` AS
  BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_job_origin_attempts_bd` BEFORE DELETE ON `veriq_job_origin_attempts` FOR EACH ROW BEGIN IF
  EXISTS (SELECT 1 FROM `veriq_jobs` p WHERE p.id = OLD.source_row_id AND p.`has_origin_attempt_id` = 1 AND
  CAST(p.`workspace_id` AS BINARY) <=> CAST(OLD.`workspace_id` AS BINARY) AND CAST(p.`origin_attempt_id` AS BINARY)
  <=> CAST(OLD.`origin_attempt_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_job_request_tokens_bi` BEFORE INSERT ON `veriq_job_request_tokens` FOR EACH ROW BEGIN IF NOT
  EXISTS (SELECT 1 FROM `veriq_jobs` p WHERE p.id = NEW.source_row_id AND p.`has_requester_service_token_id` = 1 AND
  CAST(p.`requester_service_token_id` AS BINARY) <=> CAST(NEW.`requester_service_token_id` AS BINARY) FOR SHARE)
  THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_job_request_tokens_bu` BEFORE UPDATE ON `veriq_job_request_tokens` FOR EACH ROW BEGIN IF NOT
  (CAST(OLD.`source_row_id` AS BINARY) <=> CAST(NEW.`source_row_id` AS BINARY) AND
  CAST(OLD.`requester_service_token_id` AS BINARY) <=> CAST(NEW.`requester_service_token_id` AS BINARY)) OR NOT
  EXISTS (SELECT 1 FROM `veriq_jobs` p WHERE p.id = NEW.source_row_id AND p.`has_requester_service_token_id` = 1 AND
  CAST(p.`requester_service_token_id` AS BINARY) <=> CAST(NEW.`requester_service_token_id` AS BINARY) FOR SHARE)
  THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_job_request_tokens_bd` BEFORE DELETE ON `veriq_job_request_tokens` FOR EACH ROW BEGIN IF EXISTS
  (SELECT 1 FROM `veriq_jobs` p WHERE p.id = OLD.source_row_id AND p.`has_requester_service_token_id` = 1 AND
  CAST(p.`requester_service_token_id` AS BINARY) <=> CAST(OLD.`requester_service_token_id` AS BINARY) FOR SHARE)
  THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_job_server_compilations_bi` BEFORE INSERT ON `veriq_job_server_compilations` FOR EACH ROW BEGIN
  IF NOT EXISTS (SELECT 1 FROM `veriq_jobs` p WHERE p.id = NEW.source_row_id AND p.`has_server_compilation_id` = 1
  AND CAST(p.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY) AND CAST(p.`business_id` AS BINARY)
  <=> CAST(NEW.`business_id` AS BINARY) AND CAST(p.`server_compilation_id` AS BINARY) <=>
  CAST(NEW.`server_compilation_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_job_server_compilations_bu` BEFORE UPDATE ON `veriq_job_server_compilations` FOR EACH ROW BEGIN
  IF NOT (CAST(OLD.`source_row_id` AS BINARY) <=> CAST(NEW.`source_row_id` AS BINARY) AND CAST(OLD.`workspace_id` AS
  BINARY) <=> CAST(NEW.`workspace_id` AS BINARY) AND CAST(OLD.`business_id` AS BINARY) <=> CAST(NEW.`business_id` AS
  BINARY) AND CAST(OLD.`server_compilation_id` AS BINARY) <=> CAST(NEW.`server_compilation_id` AS BINARY)) OR NOT
  EXISTS (SELECT 1 FROM `veriq_jobs` p WHERE p.id = NEW.source_row_id AND p.`has_server_compilation_id` = 1 AND
  CAST(p.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY) AND CAST(p.`business_id` AS BINARY) <=>
  CAST(NEW.`business_id` AS BINARY) AND CAST(p.`server_compilation_id` AS BINARY) <=>
  CAST(NEW.`server_compilation_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_job_server_compilations_bd` BEFORE DELETE ON `veriq_job_server_compilations` FOR EACH ROW BEGIN
  IF EXISTS (SELECT 1 FROM `veriq_jobs` p WHERE p.id = OLD.source_row_id AND p.`has_server_compilation_id` = 1 AND
  CAST(p.`workspace_id` AS BINARY) <=> CAST(OLD.`workspace_id` AS BINARY) AND CAST(p.`business_id` AS BINARY) <=>
  CAST(OLD.`business_id` AS BINARY) AND CAST(p.`server_compilation_id` AS BINARY) <=>
  CAST(OLD.`server_compilation_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_job_test_subjects_bi` BEFORE INSERT ON `veriq_job_test_subjects` FOR EACH ROW BEGIN IF NOT
  EXISTS (SELECT 1 FROM `veriq_jobs` p WHERE p.id = NEW.source_row_id AND p.`has_run_id` = 1 AND
  CAST(p.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY) AND CAST(p.`run_id` AS BINARY) <=>
  CAST(NEW.`run_id` AS BINARY) AND CAST(p.`case_execution_id` AS BINARY) <=> CAST(NEW.`case_execution_id` AS BINARY)
  FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_job_test_subjects_bu` BEFORE UPDATE ON `veriq_job_test_subjects` FOR EACH ROW BEGIN IF NOT
  (CAST(OLD.`source_row_id` AS BINARY) <=> CAST(NEW.`source_row_id` AS BINARY) AND CAST(OLD.`workspace_id` AS
  BINARY) <=> CAST(NEW.`workspace_id` AS BINARY) AND CAST(OLD.`run_id` AS BINARY) <=> CAST(NEW.`run_id` AS BINARY)
  AND CAST(OLD.`case_execution_id` AS BINARY) <=> CAST(NEW.`case_execution_id` AS BINARY)) OR NOT EXISTS (SELECT 1
  FROM `veriq_jobs` p WHERE p.id = NEW.source_row_id AND p.`has_run_id` = 1 AND CAST(p.`workspace_id` AS BINARY) <=>
  CAST(NEW.`workspace_id` AS BINARY) AND CAST(p.`run_id` AS BINARY) <=> CAST(NEW.`run_id` AS BINARY) AND
  CAST(p.`case_execution_id` AS BINARY) <=> CAST(NEW.`case_execution_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE
  '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_job_test_subjects_bd` BEFORE DELETE ON `veriq_job_test_subjects` FOR EACH ROW BEGIN IF EXISTS
  (SELECT 1 FROM `veriq_jobs` p WHERE p.id = OLD.source_row_id AND p.`has_run_id` = 1 AND CAST(p.`workspace_id` AS
  BINARY) <=> CAST(OLD.`workspace_id` AS BINARY) AND CAST(p.`run_id` AS BINARY) <=> CAST(OLD.`run_id` AS BINARY) AND
  CAST(p.`case_execution_id` AS BINARY) <=> CAST(OLD.`case_execution_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE
  '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_job_validation_keys_bi` BEFORE INSERT ON `veriq_job_validation_keys` FOR EACH ROW BEGIN IF NOT
  EXISTS (SELECT 1 FROM `veriq_jobs` p WHERE p.id = NEW.source_row_id AND p.`has_validation_key` = 1 AND
  CAST(p.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY) AND CAST(p.`validation_key` AS BINARY) <=>
  CAST(NEW.`validation_key` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_job_validation_keys_bu` BEFORE UPDATE ON `veriq_job_validation_keys` FOR EACH ROW BEGIN IF NOT
  (CAST(OLD.`source_row_id` AS BINARY) <=> CAST(NEW.`source_row_id` AS BINARY) AND CAST(OLD.`workspace_id` AS
  BINARY) <=> CAST(NEW.`workspace_id` AS BINARY) AND CAST(OLD.`validation_key` AS BINARY) <=>
  CAST(NEW.`validation_key` AS BINARY)) OR NOT EXISTS (SELECT 1 FROM `veriq_jobs` p WHERE p.id = NEW.source_row_id
  AND p.`has_validation_key` = 1 AND CAST(p.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY) AND
  CAST(p.`validation_key` AS BINARY) <=> CAST(NEW.`validation_key` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE
  '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_job_validation_keys_bd` BEFORE DELETE ON `veriq_job_validation_keys` FOR EACH ROW BEGIN IF
  EXISTS (SELECT 1 FROM `veriq_jobs` p WHERE p.id = OLD.source_row_id AND p.`has_validation_key` = 1 AND
  CAST(p.`workspace_id` AS BINARY) <=> CAST(OLD.`workspace_id` AS BINARY) AND CAST(p.`validation_key` AS BINARY) <=>
  CAST(OLD.`validation_key` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_jobs_relations_ai` AFTER INSERT ON `veriq_jobs` FOR EACH ROW BEGIN IF NEW.`has_validation_key` =
  1 THEN INSERT INTO `veriq_job_validation_keys` (`source_row_id`, `workspace_id`, `validation_key`, `created_at`,
  `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id, NEW.`workspace_id`, NEW.`validation_key`,
  NEW.created_at, NEW.updated_at, NEW.created_by, NEW.updated_by); END IF; IF NEW.`has_server_compilation_id` = 1
  THEN INSERT INTO `veriq_job_server_compilations` (`source_row_id`, `workspace_id`, `business_id`,
  `server_compilation_id`, `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id,
  NEW.`workspace_id`, NEW.`business_id`, NEW.`server_compilation_id`, NEW.created_at, NEW.updated_at,
  NEW.created_by, NEW.updated_by); END IF; IF NEW.`has_active_attempt_id` = 1 THEN INSERT INTO
  `veriq_job_active_attempts` (`source_row_id`, `workspace_id`, `business_id`, `active_attempt_id`, `created_at`,
  `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id, NEW.`workspace_id`, NEW.`business_id`,
  NEW.`active_attempt_id`, NEW.created_at, NEW.updated_at, NEW.created_by, NEW.updated_by); END IF; IF
  NEW.`has_run_id` = 1 THEN INSERT INTO `veriq_job_test_subjects` (`source_row_id`, `workspace_id`, `run_id`,
  `case_execution_id`, `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id, NEW.`workspace_id`,
  NEW.`run_id`, NEW.`case_execution_id`, NEW.created_at, NEW.updated_at, NEW.created_by, NEW.updated_by); END IF; IF
  NEW.`has_requester_service_token_id` = 1 THEN INSERT INTO `veriq_job_request_tokens` (`source_row_id`,
  `requester_service_token_id`, `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id,
  NEW.`requester_service_token_id`, NEW.created_at, NEW.updated_at, NEW.created_by, NEW.updated_by); END IF; IF
  NEW.`has_origin_attempt_id` = 1 THEN INSERT INTO `veriq_job_origin_attempts` (`source_row_id`, `workspace_id`,
  `origin_attempt_id`, `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id, NEW.`workspace_id`,
  NEW.`origin_attempt_id`, NEW.created_at, NEW.updated_at, NEW.created_by, NEW.updated_by); END IF; IF
  NEW.`has_maintenance_id` = 1 THEN INSERT INTO `veriq_job_maintenance_receipts` (`source_row_id`, `workspace_id`,
  `maintenance_id`, `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id, NEW.`workspace_id`,
  NEW.`maintenance_id`, NEW.created_at, NEW.updated_at, NEW.created_by, NEW.updated_by); END IF; END

CREATE TRIGGER `trg_jobs_relations_au` AFTER UPDATE ON `veriq_jobs` FOR EACH ROW BEGIN IF OLD.`has_maintenance_id`=1
  AND (NEW.`has_maintenance_id`=0 OR NOT (CAST(OLD.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY))
  OR NOT (CAST(OLD.`maintenance_id` AS BINARY) <=> CAST(NEW.`maintenance_id` AS BINARY))) THEN DELETE FROM
  `veriq_job_maintenance_receipts` WHERE source_row_id=OLD.id; END IF; IF OLD.`has_origin_attempt_id`=1 AND
  (NEW.`has_origin_attempt_id`=0 OR NOT (CAST(OLD.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY))
  OR NOT (CAST(OLD.`origin_attempt_id` AS BINARY) <=> CAST(NEW.`origin_attempt_id` AS BINARY))) THEN DELETE FROM
  `veriq_job_origin_attempts` WHERE source_row_id=OLD.id; END IF; IF OLD.`has_requester_service_token_id`=1 AND
  (NEW.`has_requester_service_token_id`=0 OR NOT (CAST(OLD.`requester_service_token_id` AS BINARY) <=>
  CAST(NEW.`requester_service_token_id` AS BINARY))) THEN DELETE FROM `veriq_job_request_tokens` WHERE
  source_row_id=OLD.id; END IF; IF OLD.`has_run_id`=1 AND (NEW.`has_run_id`=0 OR NOT (CAST(OLD.`workspace_id` AS
  BINARY) <=> CAST(NEW.`workspace_id` AS BINARY)) OR NOT (CAST(OLD.`run_id` AS BINARY) <=> CAST(NEW.`run_id` AS
  BINARY)) OR NOT (CAST(OLD.`case_execution_id` AS BINARY) <=> CAST(NEW.`case_execution_id` AS BINARY))) THEN DELETE
  FROM `veriq_job_test_subjects` WHERE source_row_id=OLD.id; END IF; IF OLD.`has_active_attempt_id`=1 AND
  (NEW.`has_active_attempt_id`=0 OR NOT (CAST(OLD.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY))
  OR NOT (CAST(OLD.`business_id` AS BINARY) <=> CAST(NEW.`business_id` AS BINARY)) OR NOT
  (CAST(OLD.`active_attempt_id` AS BINARY) <=> CAST(NEW.`active_attempt_id` AS BINARY))) THEN DELETE FROM
  `veriq_job_active_attempts` WHERE source_row_id=OLD.id; END IF; IF OLD.`has_server_compilation_id`=1 AND
  (NEW.`has_server_compilation_id`=0 OR NOT (CAST(OLD.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS
  BINARY)) OR NOT (CAST(OLD.`business_id` AS BINARY) <=> CAST(NEW.`business_id` AS BINARY)) OR NOT
  (CAST(OLD.`server_compilation_id` AS BINARY) <=> CAST(NEW.`server_compilation_id` AS BINARY))) THEN DELETE FROM
  `veriq_job_server_compilations` WHERE source_row_id=OLD.id; END IF; IF OLD.`has_validation_key`=1 AND
  (NEW.`has_validation_key`=0 OR NOT (CAST(OLD.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY)) OR
  NOT (CAST(OLD.`validation_key` AS BINARY) <=> CAST(NEW.`validation_key` AS BINARY))) THEN DELETE FROM
  `veriq_job_validation_keys` WHERE source_row_id=OLD.id; END IF; IF NEW.`has_validation_key`=1 AND
  (OLD.`has_validation_key`=0 OR NOT (CAST(OLD.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY)) OR
  NOT (CAST(OLD.`validation_key` AS BINARY) <=> CAST(NEW.`validation_key` AS BINARY))) THEN INSERT INTO
  `veriq_job_validation_keys` (`source_row_id`, `workspace_id`, `validation_key`, `created_at`, `updated_at`,
  `created_by`, `updated_by`) VALUES (NEW.id, NEW.`workspace_id`, NEW.`validation_key`, NEW.updated_at,
  NEW.updated_at, NEW.updated_by, NEW.updated_by); END IF; IF NEW.`has_server_compilation_id`=1 AND
  (OLD.`has_server_compilation_id`=0 OR NOT (CAST(OLD.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS
  BINARY)) OR NOT (CAST(OLD.`business_id` AS BINARY) <=> CAST(NEW.`business_id` AS BINARY)) OR NOT
  (CAST(OLD.`server_compilation_id` AS BINARY) <=> CAST(NEW.`server_compilation_id` AS BINARY))) THEN INSERT INTO
  `veriq_job_server_compilations` (`source_row_id`, `workspace_id`, `business_id`, `server_compilation_id`,
  `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id, NEW.`workspace_id`, NEW.`business_id`,
  NEW.`server_compilation_id`, NEW.updated_at, NEW.updated_at, NEW.updated_by, NEW.updated_by); END IF; IF
  NEW.`has_active_attempt_id`=1 AND (OLD.`has_active_attempt_id`=0 OR NOT (CAST(OLD.`workspace_id` AS BINARY) <=>
  CAST(NEW.`workspace_id` AS BINARY)) OR NOT (CAST(OLD.`business_id` AS BINARY) <=> CAST(NEW.`business_id` AS
  BINARY)) OR NOT (CAST(OLD.`active_attempt_id` AS BINARY) <=> CAST(NEW.`active_attempt_id` AS BINARY))) THEN INSERT
  INTO `veriq_job_active_attempts` (`source_row_id`, `workspace_id`, `business_id`, `active_attempt_id`,
  `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id, NEW.`workspace_id`, NEW.`business_id`,
  NEW.`active_attempt_id`, NEW.updated_at, NEW.updated_at, NEW.updated_by, NEW.updated_by); END IF; IF
  NEW.`has_run_id`=1 AND (OLD.`has_run_id`=0 OR NOT (CAST(OLD.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id`
  AS BINARY)) OR NOT (CAST(OLD.`run_id` AS BINARY) <=> CAST(NEW.`run_id` AS BINARY)) OR NOT
  (CAST(OLD.`case_execution_id` AS BINARY) <=> CAST(NEW.`case_execution_id` AS BINARY))) THEN INSERT INTO
  `veriq_job_test_subjects` (`source_row_id`, `workspace_id`, `run_id`, `case_execution_id`, `created_at`,
  `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id, NEW.`workspace_id`, NEW.`run_id`,
  NEW.`case_execution_id`, NEW.updated_at, NEW.updated_at, NEW.updated_by, NEW.updated_by); END IF; IF
  NEW.`has_requester_service_token_id`=1 AND (OLD.`has_requester_service_token_id`=0 OR NOT
  (CAST(OLD.`requester_service_token_id` AS BINARY) <=> CAST(NEW.`requester_service_token_id` AS BINARY))) THEN
  INSERT INTO `veriq_job_request_tokens` (`source_row_id`, `requester_service_token_id`, `created_at`, `updated_at`,
  `created_by`, `updated_by`) VALUES (NEW.id, NEW.`requester_service_token_id`, NEW.updated_at, NEW.updated_at,
  NEW.updated_by, NEW.updated_by); END IF; IF NEW.`has_origin_attempt_id`=1 AND (OLD.`has_origin_attempt_id`=0 OR
  NOT (CAST(OLD.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY)) OR NOT
  (CAST(OLD.`origin_attempt_id` AS BINARY) <=> CAST(NEW.`origin_attempt_id` AS BINARY))) THEN INSERT INTO
  `veriq_job_origin_attempts` (`source_row_id`, `workspace_id`, `origin_attempt_id`, `created_at`, `updated_at`,
  `created_by`, `updated_by`) VALUES (NEW.id, NEW.`workspace_id`, NEW.`origin_attempt_id`, NEW.updated_at,
  NEW.updated_at, NEW.updated_by, NEW.updated_by); END IF; IF NEW.`has_maintenance_id`=1 AND
  (OLD.`has_maintenance_id`=0 OR NOT (CAST(OLD.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY)) OR
  NOT (CAST(OLD.`maintenance_id` AS BINARY) <=> CAST(NEW.`maintenance_id` AS BINARY))) THEN INSERT INTO
  `veriq_job_maintenance_receipts` (`source_row_id`, `workspace_id`, `maintenance_id`, `created_at`, `updated_at`,
  `created_by`, `updated_by`) VALUES (NEW.id, NEW.`workspace_id`, NEW.`maintenance_id`, NEW.updated_at,
  NEW.updated_at, NEW.updated_by, NEW.updated_by); END IF; END

CREATE TRIGGER `trg_notification_deliveries_bi` BEFORE INSERT ON `veriq_notification_deliveries` FOR EACH ROW BEGIN
  IF NOT EXISTS (SELECT 1 FROM `veriq_notifications` p WHERE p.id = NEW.source_row_id AND p.`has_sequence` = 1 AND
  CAST(p.`user_id` AS BINARY) <=> CAST(NEW.`user_id` AS BINARY) AND CAST(p.`sequence` AS BINARY) <=>
  CAST(NEW.`sequence` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_notification_deliveries_bu` BEFORE UPDATE ON `veriq_notification_deliveries` FOR EACH ROW BEGIN
  IF NOT (CAST(OLD.`source_row_id` AS BINARY) <=> CAST(NEW.`source_row_id` AS BINARY) AND CAST(OLD.`user_id` AS
  BINARY) <=> CAST(NEW.`user_id` AS BINARY) AND CAST(OLD.`sequence` AS BINARY) <=> CAST(NEW.`sequence` AS BINARY))
  OR NOT EXISTS (SELECT 1 FROM `veriq_notifications` p WHERE p.id = NEW.source_row_id AND p.`has_sequence` = 1 AND
  CAST(p.`user_id` AS BINARY) <=> CAST(NEW.`user_id` AS BINARY) AND CAST(p.`sequence` AS BINARY) <=>
  CAST(NEW.`sequence` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_notification_deliveries_bd` BEFORE DELETE ON `veriq_notification_deliveries` FOR EACH ROW BEGIN
  IF EXISTS (SELECT 1 FROM `veriq_notifications` p WHERE p.id = OLD.source_row_id AND p.`has_sequence` = 1 AND
  CAST(p.`user_id` AS BINARY) <=> CAST(OLD.`user_id` AS BINARY) AND CAST(p.`sequence` AS BINARY) <=>
  CAST(OLD.`sequence` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_notification_reads_bi` BEFORE INSERT ON `veriq_notification_reads` FOR EACH ROW BEGIN IF NOT
  EXISTS (SELECT 1 FROM `veriq_notifications` p WHERE p.id = NEW.source_row_id AND p.`has_read_at` = 1 AND
  CAST(p.`read_at` AS BINARY) <=> CAST(NEW.`read_at` AS BINARY) AND CAST(p.`user_id` AS BINARY) <=>
  CAST(NEW.`user_id` AS BINARY) AND CAST(p.`sequence` AS BINARY) <=> CAST(NEW.`sequence` AS BINARY) FOR SHARE) THEN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_notification_reads_bu` BEFORE UPDATE ON `veriq_notification_reads` FOR EACH ROW BEGIN IF NOT
  (CAST(OLD.`source_row_id` AS BINARY) <=> CAST(NEW.`source_row_id` AS BINARY) AND CAST(OLD.`read_at` AS BINARY) <=>
  CAST(NEW.`read_at` AS BINARY) AND CAST(OLD.`user_id` AS BINARY) <=> CAST(NEW.`user_id` AS BINARY) AND
  CAST(OLD.`sequence` AS BINARY) <=> CAST(NEW.`sequence` AS BINARY)) OR NOT EXISTS (SELECT 1 FROM
  `veriq_notifications` p WHERE p.id = NEW.source_row_id AND p.`has_read_at` = 1 AND CAST(p.`read_at` AS BINARY) <=>
  CAST(NEW.`read_at` AS BINARY) AND CAST(p.`user_id` AS BINARY) <=> CAST(NEW.`user_id` AS BINARY) AND
  CAST(p.`sequence` AS BINARY) <=> CAST(NEW.`sequence` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_notification_reads_bd` BEFORE DELETE ON `veriq_notification_reads` FOR EACH ROW BEGIN IF EXISTS
  (SELECT 1 FROM `veriq_notifications` p WHERE p.id = OLD.source_row_id AND p.`has_read_at` = 1 AND CAST(p.`read_at`
  AS BINARY) <=> CAST(OLD.`read_at` AS BINARY) AND CAST(p.`user_id` AS BINARY) <=> CAST(OLD.`user_id` AS BINARY) AND
  CAST(p.`sequence` AS BINARY) <=> CAST(OLD.`sequence` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_notifications_relations_ai` AFTER INSERT ON `veriq_notifications` FOR EACH ROW BEGIN IF
  NEW.`has_sequence` = 1 THEN INSERT INTO `veriq_notification_deliveries` (`source_row_id`, `user_id`, `sequence`,
  `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id, NEW.`user_id`, NEW.`sequence`,
  NEW.created_at, NEW.updated_at, NEW.created_by, NEW.updated_by); END IF; IF NEW.`has_read_at` = 1 THEN INSERT INTO
  `veriq_notification_reads` (`source_row_id`, `read_at`, `user_id`, `sequence`, `created_at`, `updated_at`,
  `created_by`, `updated_by`) VALUES (NEW.id, NEW.`read_at`, NEW.`user_id`, NEW.`sequence`, NEW.created_at,
  NEW.updated_at, NEW.created_by, NEW.updated_by); END IF; END

CREATE TRIGGER `trg_notifications_relations_au` AFTER UPDATE ON `veriq_notifications` FOR EACH ROW BEGIN IF
  OLD.`has_read_at`=1 AND (NEW.`has_read_at`=0 OR NOT (CAST(OLD.`read_at` AS BINARY) <=> CAST(NEW.`read_at` AS
  BINARY)) OR NOT (CAST(OLD.`user_id` AS BINARY) <=> CAST(NEW.`user_id` AS BINARY)) OR NOT (CAST(OLD.`sequence` AS
  BINARY) <=> CAST(NEW.`sequence` AS BINARY))) THEN DELETE FROM `veriq_notification_reads` WHERE
  source_row_id=OLD.id; END IF; IF OLD.`has_sequence`=1 AND (NEW.`has_sequence`=0 OR NOT (CAST(OLD.`user_id` AS
  BINARY) <=> CAST(NEW.`user_id` AS BINARY)) OR NOT (CAST(OLD.`sequence` AS BINARY) <=> CAST(NEW.`sequence` AS
  BINARY))) THEN DELETE FROM `veriq_notification_deliveries` WHERE source_row_id=OLD.id; END IF; IF
  NEW.`has_sequence`=1 AND (OLD.`has_sequence`=0 OR NOT (CAST(OLD.`user_id` AS BINARY) <=> CAST(NEW.`user_id` AS
  BINARY)) OR NOT (CAST(OLD.`sequence` AS BINARY) <=> CAST(NEW.`sequence` AS BINARY))) THEN INSERT INTO
  `veriq_notification_deliveries` (`source_row_id`, `user_id`, `sequence`, `created_at`, `updated_at`, `created_by`,
  `updated_by`) VALUES (NEW.id, NEW.`user_id`, NEW.`sequence`, NEW.updated_at, NEW.updated_at, NEW.updated_by,
  NEW.updated_by); END IF; IF NEW.`has_read_at`=1 AND (OLD.`has_read_at`=0 OR NOT (CAST(OLD.`read_at` AS BINARY) <=>
  CAST(NEW.`read_at` AS BINARY)) OR NOT (CAST(OLD.`user_id` AS BINARY) <=> CAST(NEW.`user_id` AS BINARY)) OR NOT
  (CAST(OLD.`sequence` AS BINARY) <=> CAST(NEW.`sequence` AS BINARY))) THEN INSERT INTO `veriq_notification_reads`
  (`source_row_id`, `read_at`, `user_id`, `sequence`, `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES
  (NEW.id, NEW.`read_at`, NEW.`user_id`, NEW.`sequence`, NEW.updated_at, NEW.updated_at, NEW.updated_by,
  NEW.updated_by); END IF; END

CREATE TRIGGER `trg_publication_attempt_uploads_bi` BEFORE INSERT ON `veriq_publication_attempt_uploads` FOR EACH
  ROW BEGIN IF NOT EXISTS (SELECT 1 FROM `veriq_artifact_publications` p WHERE p.id = NEW.source_row_id AND
  p.`has_upload_id` = 1 AND CAST(p.`upload_id` AS BINARY) <=> CAST(NEW.`upload_id` AS BINARY) FOR SHARE) THEN SIGNAL
  SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_publication_attempt_uploads_bu` BEFORE UPDATE ON `veriq_publication_attempt_uploads` FOR EACH
  ROW BEGIN IF NOT (CAST(OLD.`source_row_id` AS BINARY) <=> CAST(NEW.`source_row_id` AS BINARY) AND
  CAST(OLD.`upload_id` AS BINARY) <=> CAST(NEW.`upload_id` AS BINARY)) OR NOT EXISTS (SELECT 1 FROM
  `veriq_artifact_publications` p WHERE p.id = NEW.source_row_id AND p.`has_upload_id` = 1 AND CAST(p.`upload_id` AS
  BINARY) <=> CAST(NEW.`upload_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_publication_attempt_uploads_bd` BEFORE DELETE ON `veriq_publication_attempt_uploads` FOR EACH
  ROW BEGIN IF EXISTS (SELECT 1 FROM `veriq_artifact_publications` p WHERE p.id = OLD.source_row_id AND
  p.`has_upload_id` = 1 AND CAST(p.`upload_id` AS BINARY) <=> CAST(OLD.`upload_id` AS BINARY) FOR SHARE) THEN SIGNAL
  SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_publication_offline_uploads_bi` BEFORE INSERT ON `veriq_publication_offline_uploads` FOR EACH
  ROW BEGIN IF NOT EXISTS (SELECT 1 FROM `veriq_artifact_publications` p WHERE p.id = NEW.source_row_id AND
  p.`has_offline_upload_id` = 1 AND CAST(p.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY) AND
  CAST(p.`offline_upload_id` AS BINARY) <=> CAST(NEW.`offline_upload_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE
  '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_publication_offline_uploads_bu` BEFORE UPDATE ON `veriq_publication_offline_uploads` FOR EACH
  ROW BEGIN IF NOT (CAST(OLD.`source_row_id` AS BINARY) <=> CAST(NEW.`source_row_id` AS BINARY) AND
  CAST(OLD.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY) AND CAST(OLD.`offline_upload_id` AS
  BINARY) <=> CAST(NEW.`offline_upload_id` AS BINARY)) OR NOT EXISTS (SELECT 1 FROM `veriq_artifact_publications` p
  WHERE p.id = NEW.source_row_id AND p.`has_offline_upload_id` = 1 AND CAST(p.`workspace_id` AS BINARY) <=>
  CAST(NEW.`workspace_id` AS BINARY) AND CAST(p.`offline_upload_id` AS BINARY) <=> CAST(NEW.`offline_upload_id` AS
  BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_publication_offline_uploads_bd` BEFORE DELETE ON `veriq_publication_offline_uploads` FOR EACH
  ROW BEGIN IF EXISTS (SELECT 1 FROM `veriq_artifact_publications` p WHERE p.id = OLD.source_row_id AND
  p.`has_offline_upload_id` = 1 AND CAST(p.`workspace_id` AS BINARY) <=> CAST(OLD.`workspace_id` AS BINARY) AND
  CAST(p.`offline_upload_id` AS BINARY) <=> CAST(OLD.`offline_upload_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE
  '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_run_plans_bi` BEFORE INSERT ON `veriq_run_plans` FOR EACH ROW BEGIN IF NOT EXISTS (SELECT 1 FROM
  `veriq_runs` p WHERE p.id = NEW.source_row_id AND p.`has_plan_id` = 1 AND CAST(p.`plan_revision` AS BINARY) <=>
  CAST(NEW.`plan_revision` AS BINARY) AND CAST(p.`plan_id` AS BINARY) <=> CAST(NEW.`plan_id` AS BINARY) AND
  CAST(p.`plan_sequence` AS BINARY) <=> CAST(NEW.`plan_sequence` AS BINARY) AND CAST(p.`workspace_id` AS BINARY) <=>
  CAST(NEW.`workspace_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_run_plans_bu` BEFORE UPDATE ON `veriq_run_plans` FOR EACH ROW BEGIN IF NOT
  (CAST(OLD.`source_row_id` AS BINARY) <=> CAST(NEW.`source_row_id` AS BINARY) AND CAST(OLD.`plan_revision` AS
  BINARY) <=> CAST(NEW.`plan_revision` AS BINARY) AND CAST(OLD.`plan_id` AS BINARY) <=> CAST(NEW.`plan_id` AS
  BINARY) AND CAST(OLD.`plan_sequence` AS BINARY) <=> CAST(NEW.`plan_sequence` AS BINARY) AND
  CAST(OLD.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY)) OR NOT EXISTS (SELECT 1 FROM
  `veriq_runs` p WHERE p.id = NEW.source_row_id AND p.`has_plan_id` = 1 AND CAST(p.`plan_revision` AS BINARY) <=>
  CAST(NEW.`plan_revision` AS BINARY) AND CAST(p.`plan_id` AS BINARY) <=> CAST(NEW.`plan_id` AS BINARY) AND
  CAST(p.`plan_sequence` AS BINARY) <=> CAST(NEW.`plan_sequence` AS BINARY) AND CAST(p.`workspace_id` AS BINARY) <=>
  CAST(NEW.`workspace_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_run_plans_bd` BEFORE DELETE ON `veriq_run_plans` FOR EACH ROW BEGIN IF EXISTS (SELECT 1 FROM
  `veriq_runs` p WHERE p.id = OLD.source_row_id AND p.`has_plan_id` = 1 AND CAST(p.`plan_revision` AS BINARY) <=>
  CAST(OLD.`plan_revision` AS BINARY) AND CAST(p.`plan_id` AS BINARY) <=> CAST(OLD.`plan_id` AS BINARY) AND
  CAST(p.`plan_sequence` AS BINARY) <=> CAST(OLD.`plan_sequence` AS BINARY) AND CAST(p.`workspace_id` AS BINARY) <=>
  CAST(OLD.`workspace_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_run_request_tokens_bi` BEFORE INSERT ON `veriq_run_request_tokens` FOR EACH ROW BEGIN IF NOT
  EXISTS (SELECT 1 FROM `veriq_runs` p WHERE p.id = NEW.source_row_id AND p.`has_requester_service_token_id` = 1 AND
  CAST(p.`requester_service_token_id` AS BINARY) <=> CAST(NEW.`requester_service_token_id` AS BINARY) FOR SHARE)
  THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_run_request_tokens_bu` BEFORE UPDATE ON `veriq_run_request_tokens` FOR EACH ROW BEGIN IF NOT
  (CAST(OLD.`source_row_id` AS BINARY) <=> CAST(NEW.`source_row_id` AS BINARY) AND
  CAST(OLD.`requester_service_token_id` AS BINARY) <=> CAST(NEW.`requester_service_token_id` AS BINARY)) OR NOT
  EXISTS (SELECT 1 FROM `veriq_runs` p WHERE p.id = NEW.source_row_id AND p.`has_requester_service_token_id` = 1 AND
  CAST(p.`requester_service_token_id` AS BINARY) <=> CAST(NEW.`requester_service_token_id` AS BINARY) FOR SHARE)
  THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_run_request_tokens_bd` BEFORE DELETE ON `veriq_run_request_tokens` FOR EACH ROW BEGIN IF EXISTS
  (SELECT 1 FROM `veriq_runs` p WHERE p.id = OLD.source_row_id AND p.`has_requester_service_token_id` = 1 AND
  CAST(p.`requester_service_token_id` AS BINARY) <=> CAST(OLD.`requester_service_token_id` AS BINARY) FOR SHARE)
  THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_runs_relations_ai` AFTER INSERT ON `veriq_runs` FOR EACH ROW BEGIN IF NEW.`has_plan_id` = 1 THEN
  INSERT INTO `veriq_run_plans` (`source_row_id`, `plan_revision`, `plan_id`, `plan_sequence`, `workspace_id`,
  `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id, NEW.`plan_revision`, NEW.`plan_id`,
  NEW.`plan_sequence`, NEW.`workspace_id`, NEW.created_at, NEW.updated_at, NEW.created_by, NEW.updated_by); END IF;
  IF NEW.`has_requester_service_token_id` = 1 THEN INSERT INTO `veriq_run_request_tokens` (`source_row_id`,
  `requester_service_token_id`, `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id,
  NEW.`requester_service_token_id`, NEW.created_at, NEW.updated_at, NEW.created_by, NEW.updated_by); END IF; END

CREATE TRIGGER `trg_runs_relations_au` AFTER UPDATE ON `veriq_runs` FOR EACH ROW BEGIN IF
  OLD.`has_requester_service_token_id`=1 AND (NEW.`has_requester_service_token_id`=0 OR NOT
  (CAST(OLD.`requester_service_token_id` AS BINARY) <=> CAST(NEW.`requester_service_token_id` AS BINARY))) THEN
  DELETE FROM `veriq_run_request_tokens` WHERE source_row_id=OLD.id; END IF; IF OLD.`has_plan_id`=1 AND
  (NEW.`has_plan_id`=0 OR NOT (CAST(OLD.`plan_revision` AS BINARY) <=> CAST(NEW.`plan_revision` AS BINARY)) OR NOT
  (CAST(OLD.`plan_id` AS BINARY) <=> CAST(NEW.`plan_id` AS BINARY)) OR NOT (CAST(OLD.`plan_sequence` AS BINARY) <=>
  CAST(NEW.`plan_sequence` AS BINARY)) OR NOT (CAST(OLD.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS
  BINARY))) THEN DELETE FROM `veriq_run_plans` WHERE source_row_id=OLD.id; END IF; IF NEW.`has_plan_id`=1 AND
  (OLD.`has_plan_id`=0 OR NOT (CAST(OLD.`plan_revision` AS BINARY) <=> CAST(NEW.`plan_revision` AS BINARY)) OR NOT
  (CAST(OLD.`plan_id` AS BINARY) <=> CAST(NEW.`plan_id` AS BINARY)) OR NOT (CAST(OLD.`plan_sequence` AS BINARY) <=>
  CAST(NEW.`plan_sequence` AS BINARY)) OR NOT (CAST(OLD.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS
  BINARY))) THEN INSERT INTO `veriq_run_plans` (`source_row_id`, `plan_revision`, `plan_id`, `plan_sequence`,
  `workspace_id`, `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id, NEW.`plan_revision`,
  NEW.`plan_id`, NEW.`plan_sequence`, NEW.`workspace_id`, NEW.updated_at, NEW.updated_at, NEW.updated_by,
  NEW.updated_by); END IF; IF NEW.`has_requester_service_token_id`=1 AND (OLD.`has_requester_service_token_id`=0 OR
  NOT (CAST(OLD.`requester_service_token_id` AS BINARY) <=> CAST(NEW.`requester_service_token_id` AS BINARY))) THEN
  INSERT INTO `veriq_run_request_tokens` (`source_row_id`, `requester_service_token_id`, `created_at`, `updated_at`,
  `created_by`, `updated_by`) VALUES (NEW.id, NEW.`requester_service_token_id`, NEW.updated_at, NEW.updated_at,
  NEW.updated_by, NEW.updated_by); END IF; END

CREATE TRIGGER `trg_runtime_enrollments_relations_ai` AFTER INSERT ON `veriq_runtime_enrollments` FOR EACH ROW BEGIN
  IF NEW.`has_runtime_id` = 1 THEN INSERT INTO `veriq_enrollment_runtimes` (`source_row_id`, `runtime_id`,
  `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id, NEW.`runtime_id`, NEW.created_at,
  NEW.updated_at, NEW.created_by, NEW.updated_by); END IF; END

CREATE TRIGGER `trg_runtime_enrollments_relations_au` AFTER UPDATE ON `veriq_runtime_enrollments` FOR EACH ROW BEGIN
  IF OLD.`has_runtime_id`=1 AND (NEW.`has_runtime_id`=0 OR NOT (CAST(OLD.`runtime_id` AS BINARY) <=>
  CAST(NEW.`runtime_id` AS BINARY))) THEN DELETE FROM `veriq_enrollment_runtimes` WHERE source_row_id=OLD.id; END
  IF; IF NEW.`has_runtime_id`=1 AND (OLD.`has_runtime_id`=0 OR NOT (CAST(OLD.`runtime_id` AS BINARY) <=>
  CAST(NEW.`runtime_id` AS BINARY))) THEN INSERT INTO `veriq_enrollment_runtimes` (`source_row_id`, `runtime_id`,
  `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id, NEW.`runtime_id`, NEW.updated_at,
  NEW.updated_at, NEW.updated_by, NEW.updated_by); END IF; END

CREATE TRIGGER `trg_runtime_service_owners_bi` BEFORE INSERT ON `veriq_runtime_service_owners` FOR EACH ROW BEGIN IF
  NOT EXISTS (SELECT 1 FROM `veriq_runtimes` p WHERE p.id = NEW.source_row_id AND p.`has_owner_service_account_id` =
  1 AND CAST(p.`owner_service_account_id` AS BINARY) <=> CAST(NEW.`owner_service_account_id` AS BINARY) FOR SHARE)
  THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_runtime_service_owners_bu` BEFORE UPDATE ON `veriq_runtime_service_owners` FOR EACH ROW BEGIN IF
  NOT (CAST(OLD.`source_row_id` AS BINARY) <=> CAST(NEW.`source_row_id` AS BINARY) AND
  CAST(OLD.`owner_service_account_id` AS BINARY) <=> CAST(NEW.`owner_service_account_id` AS BINARY)) OR NOT EXISTS
  (SELECT 1 FROM `veriq_runtimes` p WHERE p.id = NEW.source_row_id AND p.`has_owner_service_account_id` = 1 AND
  CAST(p.`owner_service_account_id` AS BINARY) <=> CAST(NEW.`owner_service_account_id` AS BINARY) FOR SHARE) THEN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_runtime_service_owners_bd` BEFORE DELETE ON `veriq_runtime_service_owners` FOR EACH ROW BEGIN IF
  EXISTS (SELECT 1 FROM `veriq_runtimes` p WHERE p.id = OLD.source_row_id AND p.`has_owner_service_account_id` = 1
  AND CAST(p.`owner_service_account_id` AS BINARY) <=> CAST(OLD.`owner_service_account_id` AS BINARY) FOR SHARE)
  THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_runtime_user_owners_bi` BEFORE INSERT ON `veriq_runtime_user_owners` FOR EACH ROW BEGIN IF NOT
  EXISTS (SELECT 1 FROM `veriq_runtimes` p WHERE p.id = NEW.source_row_id AND p.`has_owner_user_id` = 1 AND
  CAST(p.`owner_user_id` AS BINARY) <=> CAST(NEW.`owner_user_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000'
  SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_runtime_user_owners_bu` BEFORE UPDATE ON `veriq_runtime_user_owners` FOR EACH ROW BEGIN IF NOT
  (CAST(OLD.`source_row_id` AS BINARY) <=> CAST(NEW.`source_row_id` AS BINARY) AND CAST(OLD.`owner_user_id` AS
  BINARY) <=> CAST(NEW.`owner_user_id` AS BINARY)) OR NOT EXISTS (SELECT 1 FROM `veriq_runtimes` p WHERE p.id =
  NEW.source_row_id AND p.`has_owner_user_id` = 1 AND CAST(p.`owner_user_id` AS BINARY) <=> CAST(NEW.`owner_user_id`
  AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF;
  END

CREATE TRIGGER `trg_runtime_user_owners_bd` BEFORE DELETE ON `veriq_runtime_user_owners` FOR EACH ROW BEGIN IF
  EXISTS (SELECT 1 FROM `veriq_runtimes` p WHERE p.id = OLD.source_row_id AND p.`has_owner_user_id` = 1 AND
  CAST(p.`owner_user_id` AS BINARY) <=> CAST(OLD.`owner_user_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000'
  SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_runtimes_relations_ai` AFTER INSERT ON `veriq_runtimes` FOR EACH ROW BEGIN IF
  NEW.`has_owner_user_id` = 1 THEN INSERT INTO `veriq_runtime_user_owners` (`source_row_id`, `owner_user_id`,
  `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id, NEW.`owner_user_id`, NEW.created_at,
  NEW.updated_at, NEW.created_by, NEW.updated_by); END IF; IF NEW.`has_owner_service_account_id` = 1 THEN INSERT
  INTO `veriq_runtime_service_owners` (`source_row_id`, `owner_service_account_id`, `created_at`, `updated_at`,
  `created_by`, `updated_by`) VALUES (NEW.id, NEW.`owner_service_account_id`, NEW.created_at, NEW.updated_at,
  NEW.created_by, NEW.updated_by); END IF; END

CREATE TRIGGER `trg_runtimes_relations_au` AFTER UPDATE ON `veriq_runtimes` FOR EACH ROW BEGIN IF
  OLD.`has_owner_service_account_id`=1 AND (NEW.`has_owner_service_account_id`=0 OR NOT
  (CAST(OLD.`owner_service_account_id` AS BINARY) <=> CAST(NEW.`owner_service_account_id` AS BINARY))) THEN DELETE
  FROM `veriq_runtime_service_owners` WHERE source_row_id=OLD.id; END IF; IF OLD.`has_owner_user_id`=1 AND
  (NEW.`has_owner_user_id`=0 OR NOT (CAST(OLD.`owner_user_id` AS BINARY) <=> CAST(NEW.`owner_user_id` AS BINARY)))
  THEN DELETE FROM `veriq_runtime_user_owners` WHERE source_row_id=OLD.id; END IF; IF NEW.`has_owner_user_id`=1 AND
  (OLD.`has_owner_user_id`=0 OR NOT (CAST(OLD.`owner_user_id` AS BINARY) <=> CAST(NEW.`owner_user_id` AS BINARY)))
  THEN INSERT INTO `veriq_runtime_user_owners` (`source_row_id`, `owner_user_id`, `created_at`, `updated_at`,
  `created_by`, `updated_by`) VALUES (NEW.id, NEW.`owner_user_id`, NEW.updated_at, NEW.updated_at, NEW.updated_by,
  NEW.updated_by); END IF; IF NEW.`has_owner_service_account_id`=1 AND (OLD.`has_owner_service_account_id`=0 OR NOT
  (CAST(OLD.`owner_service_account_id` AS BINARY) <=> CAST(NEW.`owner_service_account_id` AS BINARY))) THEN INSERT
  INTO `veriq_runtime_service_owners` (`source_row_id`, `owner_service_account_id`, `created_at`, `updated_at`,
  `created_by`, `updated_by`) VALUES (NEW.id, NEW.`owner_service_account_id`, NEW.updated_at, NEW.updated_at,
  NEW.updated_by, NEW.updated_by); END IF; END

CREATE TRIGGER `trg_validation_receipts_relations_ai` AFTER INSERT ON `veriq_validation_receipts` FOR EACH ROW BEGIN
  IF NEW.`has_server_compilation_id` = 1 THEN INSERT INTO `veriq_validation_server_sources` (`source_row_id`,
  `workspace_id`, `job_id`, `server_compilation_id`, `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES
  (NEW.id, NEW.`workspace_id`, NEW.`job_id`, NEW.`server_compilation_id`, NEW.created_at, NEW.updated_at,
  NEW.created_by, NEW.updated_by); END IF; IF NEW.`has_attempt_id` = 1 THEN INSERT INTO
  `veriq_validation_runtime_sources` (`source_row_id`, `workspace_id`, `job_id`, `attempt_id`, `runtime_id`,
  `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id, NEW.`workspace_id`, NEW.`job_id`,
  NEW.`attempt_id`, NEW.`runtime_id`, NEW.created_at, NEW.updated_at, NEW.created_by, NEW.updated_by); END IF; END

CREATE TRIGGER `trg_validation_receipts_relations_au` AFTER UPDATE ON `veriq_validation_receipts` FOR EACH ROW BEGIN
  IF OLD.`has_attempt_id`=1 AND (NEW.`has_attempt_id`=0 OR NOT (CAST(OLD.`workspace_id` AS BINARY) <=>
  CAST(NEW.`workspace_id` AS BINARY)) OR NOT (CAST(OLD.`job_id` AS BINARY) <=> CAST(NEW.`job_id` AS BINARY)) OR NOT
  (CAST(OLD.`attempt_id` AS BINARY) <=> CAST(NEW.`attempt_id` AS BINARY)) OR NOT (CAST(OLD.`runtime_id` AS BINARY)
  <=> CAST(NEW.`runtime_id` AS BINARY))) THEN DELETE FROM `veriq_validation_runtime_sources` WHERE
  source_row_id=OLD.id; END IF; IF OLD.`has_server_compilation_id`=1 AND (NEW.`has_server_compilation_id`=0 OR NOT
  (CAST(OLD.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY)) OR NOT (CAST(OLD.`job_id` AS BINARY)
  <=> CAST(NEW.`job_id` AS BINARY)) OR NOT (CAST(OLD.`server_compilation_id` AS BINARY) <=>
  CAST(NEW.`server_compilation_id` AS BINARY))) THEN DELETE FROM `veriq_validation_server_sources` WHERE
  source_row_id=OLD.id; END IF; IF NEW.`has_server_compilation_id`=1 AND (OLD.`has_server_compilation_id`=0 OR NOT
  (CAST(OLD.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY)) OR NOT (CAST(OLD.`job_id` AS BINARY)
  <=> CAST(NEW.`job_id` AS BINARY)) OR NOT (CAST(OLD.`server_compilation_id` AS BINARY) <=>
  CAST(NEW.`server_compilation_id` AS BINARY))) THEN INSERT INTO `veriq_validation_server_sources` (`source_row_id`,
  `workspace_id`, `job_id`, `server_compilation_id`, `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES
  (NEW.id, NEW.`workspace_id`, NEW.`job_id`, NEW.`server_compilation_id`, NEW.updated_at, NEW.updated_at,
  NEW.updated_by, NEW.updated_by); END IF; IF NEW.`has_attempt_id`=1 AND (OLD.`has_attempt_id`=0 OR NOT
  (CAST(OLD.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY)) OR NOT (CAST(OLD.`job_id` AS BINARY)
  <=> CAST(NEW.`job_id` AS BINARY)) OR NOT (CAST(OLD.`attempt_id` AS BINARY) <=> CAST(NEW.`attempt_id` AS BINARY))
  OR NOT (CAST(OLD.`runtime_id` AS BINARY) <=> CAST(NEW.`runtime_id` AS BINARY))) THEN INSERT INTO
  `veriq_validation_runtime_sources` (`source_row_id`, `workspace_id`, `job_id`, `attempt_id`, `runtime_id`,
  `created_at`, `updated_at`, `created_by`, `updated_by`) VALUES (NEW.id, NEW.`workspace_id`, NEW.`job_id`,
  NEW.`attempt_id`, NEW.`runtime_id`, NEW.updated_at, NEW.updated_at, NEW.updated_by, NEW.updated_by); END IF; END

CREATE TRIGGER `trg_validation_runtime_sources_bi` BEFORE INSERT ON `veriq_validation_runtime_sources` FOR EACH ROW
  BEGIN IF NOT EXISTS (SELECT 1 FROM `veriq_validation_receipts` p WHERE p.id = NEW.source_row_id AND
  p.`has_attempt_id` = 1 AND CAST(p.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY) AND
  CAST(p.`job_id` AS BINARY) <=> CAST(NEW.`job_id` AS BINARY) AND CAST(p.`attempt_id` AS BINARY) <=>
  CAST(NEW.`attempt_id` AS BINARY) AND CAST(p.`runtime_id` AS BINARY) <=> CAST(NEW.`runtime_id` AS BINARY) FOR
  SHARE) THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_validation_runtime_sources_bu` BEFORE UPDATE ON `veriq_validation_runtime_sources` FOR EACH ROW
  BEGIN IF NOT (CAST(OLD.`source_row_id` AS BINARY) <=> CAST(NEW.`source_row_id` AS BINARY) AND
  CAST(OLD.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY) AND CAST(OLD.`job_id` AS BINARY) <=>
  CAST(NEW.`job_id` AS BINARY) AND CAST(OLD.`attempt_id` AS BINARY) <=> CAST(NEW.`attempt_id` AS BINARY) AND
  CAST(OLD.`runtime_id` AS BINARY) <=> CAST(NEW.`runtime_id` AS BINARY)) OR NOT EXISTS (SELECT 1 FROM
  `veriq_validation_receipts` p WHERE p.id = NEW.source_row_id AND p.`has_attempt_id` = 1 AND CAST(p.`workspace_id`
  AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY) AND CAST(p.`job_id` AS BINARY) <=> CAST(NEW.`job_id` AS BINARY)
  AND CAST(p.`attempt_id` AS BINARY) <=> CAST(NEW.`attempt_id` AS BINARY) AND CAST(p.`runtime_id` AS BINARY) <=>
  CAST(NEW.`runtime_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_validation_runtime_sources_bd` BEFORE DELETE ON `veriq_validation_runtime_sources` FOR EACH ROW
  BEGIN IF EXISTS (SELECT 1 FROM `veriq_validation_receipts` p WHERE p.id = OLD.source_row_id AND p.`has_attempt_id`
  = 1 AND CAST(p.`workspace_id` AS BINARY) <=> CAST(OLD.`workspace_id` AS BINARY) AND CAST(p.`job_id` AS BINARY) <=>
  CAST(OLD.`job_id` AS BINARY) AND CAST(p.`attempt_id` AS BINARY) <=> CAST(OLD.`attempt_id` AS BINARY) AND
  CAST(p.`runtime_id` AS BINARY) <=> CAST(OLD.`runtime_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_validation_server_sources_bi` BEFORE INSERT ON `veriq_validation_server_sources` FOR EACH ROW
  BEGIN IF NOT EXISTS (SELECT 1 FROM `veriq_validation_receipts` p WHERE p.id = NEW.source_row_id AND
  p.`has_server_compilation_id` = 1 AND CAST(p.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY) AND
  CAST(p.`job_id` AS BINARY) <=> CAST(NEW.`job_id` AS BINARY) AND CAST(p.`server_compilation_id` AS BINARY) <=>
  CAST(NEW.`server_compilation_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_validation_server_sources_bu` BEFORE UPDATE ON `veriq_validation_server_sources` FOR EACH ROW
  BEGIN IF NOT (CAST(OLD.`source_row_id` AS BINARY) <=> CAST(NEW.`source_row_id` AS BINARY) AND
  CAST(OLD.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY) AND CAST(OLD.`job_id` AS BINARY) <=>
  CAST(NEW.`job_id` AS BINARY) AND CAST(OLD.`server_compilation_id` AS BINARY) <=> CAST(NEW.`server_compilation_id`
  AS BINARY)) OR NOT EXISTS (SELECT 1 FROM `veriq_validation_receipts` p WHERE p.id = NEW.source_row_id AND
  p.`has_server_compilation_id` = 1 AND CAST(p.`workspace_id` AS BINARY) <=> CAST(NEW.`workspace_id` AS BINARY) AND
  CAST(p.`job_id` AS BINARY) <=> CAST(NEW.`job_id` AS BINARY) AND CAST(p.`server_compilation_id` AS BINARY) <=>
  CAST(NEW.`server_compilation_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END

CREATE TRIGGER `trg_validation_server_sources_bd` BEFORE DELETE ON `veriq_validation_server_sources` FOR EACH ROW
  BEGIN IF EXISTS (SELECT 1 FROM `veriq_validation_receipts` p WHERE p.id = OLD.source_row_id AND
  p.`has_server_compilation_id` = 1 AND CAST(p.`workspace_id` AS BINARY) <=> CAST(OLD.`workspace_id` AS BINARY) AND
  CAST(p.`job_id` AS BINARY) <=> CAST(OLD.`job_id` AS BINARY) AND CAST(p.`server_compilation_id` AS BINARY) <=>
  CAST(OLD.`server_compilation_id` AS BINARY) FOR SHARE) THEN SIGNAL SQLSTATE '45000' SET
  MESSAGE_TEXT='Witness must agree with its source'; END IF; END
