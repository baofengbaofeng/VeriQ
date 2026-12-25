INSERT INTO veriq_config_groups(group_key,risk) VALUES ('HTTP_DATASET_MAX_PAGES','policy')
ON DUPLICATE KEY UPDATE group_key=veriq_config_groups.group_key;
