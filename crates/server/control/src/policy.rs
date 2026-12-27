//! Full, versioned workspace role matrix. Changes and the authorization
//! revision bumps share the workspace lock and the audit transaction.
use super::*;
use serde::Serialize;
use std::collections::BTreeSet;

const PERMISSIONS: [&str; 15] = [
    "auto_database_evidence",
    "download",
    "edit",
    "execute",
    "manage_environment",
    "manage_members",
    "manage_role_policy",
    "manage_workspace",
    "ownership",
    "publish",
    "query_database_evidence",
    "read_audit",
    "read_security_audit",
    "view",
    "view_database_evidence",
];
const FIXED: [&str; 3] = ["manage_role_policy", "ownership", "view"];
const MAX_VERSION: i64 = 9_007_199_254_740_991;

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "UPPERCASE", deny_unknown_fields)]
struct Roles {
    owner: Vec<String>,
    admin: Vec<String>,
    editor: Vec<String>,
    executor: Vec<String>,
    viewer: Vec<String>,
}
impl Default for Roles {
    fn default() -> Self {
        let owner = PERMISSIONS.map(str::to_owned).to_vec();
        let admin = owner
            .iter()
            .filter(|p| {
                !matches!(
                    p.as_str(),
                    "manage_role_policy" | "ownership" | "read_security_audit"
                )
            })
            .cloned()
            .collect();
        Self {
            owner,
            admin,
            editor: ["download", "edit", "execute", "read_audit", "view"]
                .map(str::to_owned)
                .to_vec(),
            executor: ["download", "execute", "read_audit", "view"]
                .map(str::to_owned)
                .to_vec(),
            viewer: ["read_audit", "view"].map(str::to_owned).to_vec(),
        }
    }
}
impl Roles {
    fn rows(&self) -> [(&'static str, &[String]); 5] {
        [
            ("OWNER", &self.owner),
            ("ADMIN", &self.admin),
            ("EDITOR", &self.editor),
            ("EXECUTOR", &self.executor),
            ("VIEWER", &self.viewer),
        ]
    }
    fn normalize(&mut self) -> Result<()> {
        for (role, rights) in self.rows() {
            let unique: BTreeSet<_> = rights.iter().map(String::as_str).collect();
            checked(
                unique.len() == rights.len() && unique.iter().all(|p| PERMISSIONS.contains(p)),
                INVALID,
            )?;
            checked(
                if role == "OWNER" {
                    FIXED.iter().all(|p| unique.contains(p))
                } else {
                    !unique.contains("ownership") && !unique.contains("manage_role_policy")
                },
                INVALID,
            )?;
        }
        for rights in [
            &mut self.owner,
            &mut self.admin,
            &mut self.editor,
            &mut self.executor,
            &mut self.viewer,
        ] {
            rights.sort_unstable();
        }
        Ok(())
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Change {
    version: i64,
    roles: Roles,
}

pub(super) async fn handle(
    db: &mut Db,
    r: &Request<'_>,
    a: &auth::Access,
    wid: &str,
) -> Result<Response> {
    checked(a.owner, FORBIDDEN)?;
    checked(r.query.is_empty(), INVALID)?;
    let current = query(
        "SELECT version,roles,deleted FROM veriq_workspace_role_policies WHERE workspace_id=? FOR SHARE",
    )
    .bind(a.w)
    .fetch_optional(&mut *db)
    .await?;
    let (mut version, mut roles) = if let Some(row) = current {
        checked(!row.get::<bool, _>("deleted"), BUSY)?;
        let mut stored: Roles = serde_json::from_value(row.get("roles")).map_err(|_| BUSY)?;
        stored.normalize().map_err(|_| BUSY)?;
        (row.get::<i64, _>("version"), stored)
    } else {
        (1, Roles::default())
    };
    if r.method == "PUT" {
        let mut change: Change = parse(r.body)?;
        checked(
            change.version == version && version < MAX_VERSION,
            Fault(409, "POLICY_VERSION_CONFLICT"),
        )?;
        change.roles.normalize()?;
        version += 1;
        let encoded = json!(&change.roles);
        query(
            "INSERT INTO veriq_workspace_role_policies(workspace_id,version,roles,created_by,updated_by)
              VALUES(?,?,?,?,?) ON DUPLICATE KEY UPDATE version=?,roles=?,updated_by=?",
        )
        .bind(a.w)
        .bind(version)
        .bind(&encoded)
        .bind(a.uid)
        .bind(a.uid)
        .bind(version)
        .bind(&encoded)
        .bind(a.uid)
        .execute(&mut *db)
        .await?;
        for ((role, old), (_, next)) in roles.rows().into_iter().zip(change.roles.rows()) {
            if old != next {
                // Restoring a previous matrix must not revive pending invitations,
                // password links, MCP grants or already reviewed proposals.
                query(
                    "UPDATE veriq_memberships SET revision=revision+1,updated_by=?
                    WHERE workspace_id=? AND role=? AND deleted=0",
                )
                .bind(a.uid)
                .bind(a.w)
                .bind(role)
                .execute(&mut *db)
                .await?;
            }
        }
        roles = change.roles;
        audit(
            db,
            a.w,
            &a.uid.to_string(),
            "workspace.role_policy_updated",
            wid,
            r.rid,
        )
        .await?;
    }
    Ok(response(json!({
        "version": version,
        "roles": roles,
        "defaults": Roles::default(),
        "permissions": PERMISSIONS,
        "ownerFixed": FIXED
    })))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_duplicate_unknown_and_owner_only_permissions() {
        for grant in [
            "private_dispatch",
            "ownership",
            "manage_role_policy",
            "view",
        ] {
            let mut roles = Roles::default();
            roles.viewer.push(grant.to_owned());
            assert!(roles.normalize().is_err());
        }
        let mut roles = Roles::default();
        roles.owner.retain(|p| !FIXED.contains(&p.as_str()));
        assert!(roles.normalize().is_err());
        Roles::default().normalize().unwrap();
    }
}
