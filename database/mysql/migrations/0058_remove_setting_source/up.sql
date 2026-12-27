ALTER TABLE veriq_config_groups
    DROP COLUMN source_mode,
    ALTER COLUMN setting SET DEFAULT 'unconfigured';
