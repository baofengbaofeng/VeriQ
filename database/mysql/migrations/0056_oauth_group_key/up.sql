-- Rename the existing row in place so that profiles, drafts and revision history retain the same owner.
UPDATE veriq_config_groups
SET group_key='OAUTH',updated_by=0
WHERE group_key='EMPLOYEE_OAUTH';

-- A receipt retains the original request fingerprint. Reusing its ID with a different body must still conflict.
UPDATE veriq_config_receipts
SET result=JSON_SET(result,'$.group','OAUTH'),updated_by=0
WHERE result->>'$.group'='EMPLOYEE_OAUTH';
