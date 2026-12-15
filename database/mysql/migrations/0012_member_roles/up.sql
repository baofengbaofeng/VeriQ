-- Retain the existing name so repeated DDL after an interrupted migration is safe.
ALTER TABLE access_links DROP CHECK access_links_chk_3,
    ADD CONSTRAINT access_links_chk_3 CHECK (role IN ('VIEWER','EXECUTOR','EDITOR','ADMIN'));

-- A suspended grant is retired from every authorization path. Only its current
-- revision may be offered for explicit reactivation in the administration UI.
CREATE TABLE IF NOT EXISTS membership_suspensions (
    id BIGINT PRIMARY KEY AUTO_INCREMENT COMMENT 'Internal suspension row',
    workspace_id BIGINT NOT NULL COMMENT 'Grant scope',
    membership_id BIGINT NOT NULL COMMENT 'Suspended employee grant',
    revision BIGINT NOT NULL COMMENT 'Inactive revision, invalid after removal or reactivation',
    deleted TINYINT NOT NULL DEFAULT 0 COMMENT 'Retired suspension' CHECK (deleted IN (0,1)),
    created_by BIGINT NOT NULL COMMENT 'First suspending administrator',
    created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'First suspension time in UTC',
    updated_by BIGINT NOT NULL COMMENT 'Most recent administrator',
    updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'Last change in UTC',
    UNIQUE (workspace_id,membership_id),
    CONSTRAINT fk_suspensions_grant FOREIGN KEY (workspace_id,membership_id) REFERENCES memberships(workspace_id,id),
    CONSTRAINT fk_suspensions_creator FOREIGN KEY (created_by) REFERENCES accounts(id),
    CONSTRAINT fk_suspensions_editor FOREIGN KEY (updated_by) REFERENCES accounts(id)
) ENGINE=InnoDB AUTO_INCREMENT=10000 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_as_cs COMMENT='Workspace employee suspension revisions';

-- Upgrade only workspaces without an owner. Prefer the active creator and
-- otherwise the longest-standing enabled administrator. Invalidate old grants.
UPDATE memberships dest JOIN (
    SELECT m.id,ROW_NUMBER() OVER (PARTITION BY m.workspace_id ORDER BY (w.created_by=m.account_id) DESC,m.id) AS priority
      FROM memberships m JOIN workspaces w ON w.id=m.workspace_id
      JOIN accounts a ON a.id=m.account_id LEFT JOIN account_security s ON s.account_id=a.id
      LEFT JOIN memberships owner ON owner.workspace_id=m.workspace_id AND owner.role='OWNER' AND owner.deleted=0
     WHERE m.role='ADMIN' AND m.deleted=0 AND w.deleted=0 AND a.deleted=0 AND IFNULL(s.disabled,0)=0
       AND owner.id IS NULL AND a.password_hash<>'SERVICE_DISABLED'
) candidate ON dest.id=candidate.id AND candidate.priority=1
SET dest.role='OWNER', dest.revision=dest.revision+1, dest.updated_by=0;
