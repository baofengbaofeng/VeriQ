CREATE TABLE IF NOT EXISTS workspace_archives (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Archive receipt',
    workspace_id BIGINT NOT NULL UNIQUE COMMENT 'Read-only workspace',
    revision BIGINT NOT NULL COMMENT 'Revision after archival',
    created_by BIGINT NOT NULL COMMENT 'Owner',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Archive UTC',
    updated_by BIGINT NOT NULL COMMENT 'Owner',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Receipt UTC',
    FOREIGN KEY(workspace_id) REFERENCES workspaces(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Permanent workspace archive';

CREATE OR REPLACE ALGORITHM=MERGE SQL SECURITY INVOKER VIEW effective_memberships AS
SELECT m.*, IF(ar.id IS NULL,0,1) AS archived,
    CASE WHEN ar.id IS NOT NULL THEN JSON_ARRAY('view')
         WHEN p.id IS NOT NULL THEN JSON_EXTRACT(p.roles,CONCAT('$.',m.role))
         WHEN m.role='OWNER' THEN JSON_ARRAY('auto_database_evidence','download','edit','execute','manage_environment','manage_members','manage_role_policy','manage_workspace','ownership','publish','query_database_evidence','read_audit','read_security_audit','view','view_database_evidence')
         WHEN m.role='ADMIN' THEN JSON_ARRAY('auto_database_evidence','download','edit','execute','manage_environment','manage_members','manage_workspace','publish','query_database_evidence','read_audit','view','view_database_evidence')
         WHEN m.role='EDITOR' THEN JSON_ARRAY('download','edit','execute','read_audit','view')
         WHEN m.role='EXECUTOR' THEN JSON_ARRAY('download','execute','read_audit','view')
         WHEN m.role='VIEWER' THEN JSON_ARRAY('read_audit','view')
    END AS permissions
FROM memberships m LEFT JOIN workspace_archives ar ON ar.workspace_id=m.workspace_id
LEFT JOIN workspace_role_policies p ON p.workspace_id=m.workspace_id
WHERE m.deleted=0 AND m.role IN ('OWNER','ADMIN','EDITOR','EXECUTOR','VIEWER')
    AND (p.id IS NULL OR (p.deleted=0 AND JSON_CONTAINS(JSON_EXTRACT(p.roles,CONCAT('$.',m.role)),JSON_QUOTE('view'))));
