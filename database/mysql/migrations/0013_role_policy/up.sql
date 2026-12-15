CREATE TABLE IF NOT EXISTS workspace_role_policies (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal policy row',
    workspace_id BIGINT NOT NULL UNIQUE COMMENT 'One authorization matrix per workspace',
    version BIGINT NOT NULL COMMENT 'Optimistic policy revision' CHECK (version BETWEEN 2 AND 9007199254740991),
    roles JSON NOT NULL COMMENT 'Complete role to capability arrays',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retirement marker' CHECK (deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'First policy author',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Policy creation time in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Most recent policy author',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Last policy change in UTC',
    CHECK (JSON_TYPE(roles)='OBJECT' AND JSON_LENGTH(roles)=5 AND JSON_TYPE(roles->'$.OWNER')='ARRAY'
        AND JSON_TYPE(roles->'$.ADMIN')='ARRAY' AND JSON_TYPE(roles->'$.EDITOR')='ARRAY'
        AND JSON_TYPE(roles->'$.EXECUTOR')='ARRAY' AND JSON_TYPE(roles->'$.VIEWER')='ARRAY'
        AND JSON_CONTAINS_PATH(roles,'all','$.OWNER','$.ADMIN','$.EDITOR','$.EXECUTOR','$.VIEWER')
        AND JSON_CONTAINS(roles->'$.OWNER',JSON_ARRAY('manage_role_policy','ownership','view'))),
    CONSTRAINT fk_role_policy_workspace FOREIGN KEY (workspace_id) REFERENCES workspaces(id),
    CONSTRAINT fk_role_policy_author FOREIGN KEY (created_by) REFERENCES accounts(id),
    CONSTRAINT fk_role_policy_editor FOREIGN KEY (updated_by) REFERENCES accounts(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Workspace role authorization policy';

-- All readers use this projection, including workers which do not have a
-- browser session. Administrative target selection uses the base table so
-- an owner can recover a member whose role lost view access.
CREATE OR REPLACE ALGORITHM=MERGE SQL SECURITY INVOKER VIEW effective_memberships AS
SELECT m.*,
    CASE WHEN p.id IS NOT NULL THEN JSON_EXTRACT(p.roles,CONCAT('$.',m.role))
         WHEN m.role='OWNER' THEN JSON_ARRAY('auto_database_evidence','download','edit','execute','manage_environment','manage_members','manage_role_policy','manage_workspace','ownership','publish','query_database_evidence','read_audit','read_security_audit','view','view_database_evidence')
         WHEN m.role='ADMIN' THEN JSON_ARRAY('auto_database_evidence','download','edit','execute','manage_environment','manage_members','manage_workspace','publish','query_database_evidence','read_audit','view','view_database_evidence')
         WHEN m.role='EDITOR' THEN JSON_ARRAY('download','edit','execute','read_audit','view')
         WHEN m.role='EXECUTOR' THEN JSON_ARRAY('download','execute','read_audit','view')
         WHEN m.role='VIEWER' THEN JSON_ARRAY('read_audit','view')
    END AS permissions
FROM memberships m LEFT JOIN workspace_role_policies p ON p.workspace_id=m.workspace_id
WHERE m.deleted=0 AND m.role IN ('OWNER','ADMIN','EDITOR','EXECUTOR','VIEWER')
    AND (p.id IS NULL OR (p.deleted=0 AND JSON_CONTAINS(JSON_EXTRACT(p.roles,CONCAT('$.',m.role)),JSON_QUOTE('view'))));
