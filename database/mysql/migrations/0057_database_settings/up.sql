-- The installer first seals existing payloads and records any initial publication in this transaction.
UPDATE veriq_config_groups SET setting='unconfigured',updated_by=0
WHERE deleted=0 AND revision=0 AND setting='';
