use super::*;
use collection::{envelope, order, pagination, selection};
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Filter {
    view: String,
    group: String,
    q: String,
    sort: String,
    page: Option<i64>,
    size: Option<i64>,
    risk: String,
    source: String,
    roles: Option<String>,
    statuses: Option<String>,
}
impl Filter {
    fn validate_consumers(&self) -> Result<()> {
        for (value, allowed) in [
            (&self.roles, &["api", "worker", "scheduler"][..]),
            (
                &self.statuses,
                &["applied", "syncing", "failed", "offline"][..],
            ),
        ] {
            if let Some(raw) = value {
                checked(self.view == "consumers" && !raw.is_empty(), INVALID)?;
                selection(raw, allowed)?;
            }
        }
        Ok(())
    }
}
pub(super) async fn read(db: &mut Db, uid: i64, raw: &str, rights: Vec<String>) -> Result<Value> {
    let f: Filter = serde_urlencoded::from_str(raw).map_err(|_| INVALID)?;
    f.validate_consumers()?;
    let (p, n) = pagination(f.page, Some(f.size.unwrap_or(25)), &f.q)?;
    checked(
        (f.group.is_empty() || GROUPS.contains(&f.group.as_str()))
            && matches!(f.risk.as_str(), "" | "restricted")
            && matches!(f.source.as_str(), "" | "database" | "deployment"),
        INVALID,
    )?;
    // The count and the page must classify a heartbeat against the same cutoff.
    let clock = query(
        "SELECT generation, UTC_TIMESTAMP(6) - INTERVAL 90 SECOND AS cutoff
         FROM veriq_config_clock WHERE singleton=1 AND deleted=0 FOR SHARE",
    )
    .fetch_one(&mut *db)
    .await?;
    let current: i64 = clock.try_get("generation")?;
    let view = f.view.as_str();
    let (fields,from,search)=match view{
    ""|"groups"=>("g.group_key,g.revision,g.risk,g.source_mode,g.setting,g.updated_at,g.created_at","veriq_config_groups g","g.group_key"),
    "proposals"=>("g.group_key,g.revision,g.risk,g.source_mode,g.setting,x.created_at,x.reason,x.candidate,x.public_id,x.revision draft,x.created_by,x.approval_required,x.expires_at,
      CASE WHEN x.state IN ('published','rejected','cancelled') THEN x.state WHEN x.base_revision<>g.revision THEN 'superseded' WHEN x.expires_at<=UTC_TIMESTAMP(6) THEN 'expired' ELSE x.state END status,a.email actor",
      "veriq_config_proposals x JOIN veriq_config_groups g ON x.group_id=g.id JOIN veriq_accounts a ON x.created_by=a.id","CONCAT_WS(' ',g.group_key,x.reason,a.email)"),
    "history"=>("g.group_key,g.revision,g.source_mode,g.setting,g.risk,x.created_at,x.revision version,x.public_id,x.setting candidate,x.reason,a.email actor,c.generation",
      "veriq_config_revisions x JOIN veriq_config_groups g ON x.group_id=g.id JOIN veriq_accounts a ON a.id=x.created_by JOIN veriq_config_changes c ON c.group_id=x.group_id AND c.revision=x.revision","CONCAT_WS(' ',g.group_key,x.revision,x.reason,a.email)"),
    "profiles"=>("g.group_key,g.revision,g.risk,g.setting,g.source_mode,x.created_at,x.public_id,x.label","veriq_config_profiles x JOIN veriq_config_groups g ON x.group_id=g.id","CONCAT_WS(' ',g.group_key,x.label)"),
    "consumers"=>("x.created_at,x.public_id,x.instance_name,x.role_name,x.heartbeat,x.applied_generation,x.checked_generation,x.error_code,x.status",
        "(SELECT i.*, CASE WHEN i.heartbeat < ? THEN 'offline' WHEN i.error_code <> '' THEN 'failed'
          WHEN i.applied_generation = ? THEN 'applied' ELSE 'syncing' END AS status
          FROM veriq_config_consumers i) x","CONCAT_WS(' ',x.role_name,x.instance_name)"),
    _=>return Err(INVALID)
 };
    let consumers = view == "consumers";
    let groups = matches!(view, "" | "groups");
    let alias = if groups { "g" } else { "x" };
    let filter = if consumers {
        checked(
            f.group.is_empty() && f.risk.is_empty() && f.source.is_empty(),
            INVALID,
        )?;
        " AND (?='' OR FIND_IN_SET(x.role_name,?)) AND (?='' OR FIND_IN_SET(x.status,?))"
    } else {
        " AND g.deleted=0 AND (?='' OR g.group_key=?) AND (?='' OR g.risk=?) AND (?='' OR g.source_mode=?)"
    };
    let direction = order(
        &f.sort,
        &[(
            "createdAt",
            if groups {
                "g.created_at"
            } else {
                "x.created_at"
            },
        )],
        &format!("{alias}.id DESC"),
    )?;
    let order = if f.sort.is_empty() {
        format!("{alias}.created_at DESC,{alias}.id DESC")
    } else {
        direction
    };
    let base = format!(
        " FROM {from} WHERE {alias}.deleted=0 AND LOCATE(LOWER(?),LOWER({search}))>0{filter}"
    );
    let mut params = vec![f.q.as_str()];
    if consumers {
        let roles = f.roles.as_deref().unwrap_or_default();
        let statuses = f.statuses.as_deref().unwrap_or_default();
        params.extend([roles, roles, statuses, statuses]);
    } else {
        params.extend([
            &*f.group, &*f.group, &*f.risk, &*f.risk, &*f.source, &*f.source,
        ]);
    }
    let count = format!("SELECT COUNT(*){base}");
    let sql = format!("SELECT {fields}{base} ORDER BY {order} LIMIT ? OFFSET ?");
    let mut total = query_scalar::<_, i64>(&count);
    let mut selected = query(&sql);
    if consumers {
        let cutoff: PlainDateTime = clock.try_get("cutoff")?;
        total = total.bind(cutoff).bind(current);
        selected = selected.bind(cutoff).bind(current);
    }
    for v in params {
        total = total.bind(v);
        selected = selected.bind(v);
    }
    let total = total.fetch_one(&mut *db).await?;
    let rows = selected
        .bind(n)
        .bind((p - 1) * n)
        .fetch_all(&mut *db)
        .await?;
    let mut items = vec![];
    for row in rows {
        let mut data = json!({"createdAt":timestamp(row.try_get("created_at")?)});
        if !groups {
            data["id"] = json!(row.try_get::<String, _>("public_id")?);
        }
        if consumers {
            for (key, col) in [
                ("instance", "instance_name"),
                ("role", "role_name"),
                ("status", "status"),
                ("error", "error_code"),
            ] {
                data[key] = json!(row.try_get::<String, _>(col)?);
            }
            data["checked"] = json!(row.try_get::<i64, _>("checked_generation")?.to_string());
            data["applied"] = json!(row.try_get::<i64, _>("applied_generation")?.to_string());
            data["heartbeat"] = json!(timestamp(row.try_get("heartbeat")?));
        } else {
            let key: String = row.try_get("group_key")?;
            let rev: i64 = row.try_get("revision")?;
            let setting = if rev == 0 {
                String::from("deployment")
            } else {
                row.try_get("setting")?
            };
            data["group"] = json!(key);
            data["revision"] = json!(rev.to_string());
            data["value"] = json!(setting);
            data["source"] = json!(row.try_get::<String, _>("source_mode")?);
            data["risk"] = json!(row.try_get::<String, _>("risk")?);
            if groups {
                data["updatedAt"] = json!(timestamp(row.try_get("updated_at")?));
            }
            if view == "profiles" {
                data["label"] = json!(row.try_get::<String, _>("label")?);
            }
            if matches!(view, "history" | "proposals") {
                for k in ["candidate", "actor", "reason"] {
                    data[k] = json!(row.try_get::<String, _>(k)?);
                }
                if view == "proposals" {
                    data["mine"] = json!(uid == row.try_get::<i64, _>("created_by")?);
                    data["status"] = json!(row.try_get::<String, _>("status")?);
                    data["proposalRevision"] = json!(row.try_get::<i64, _>("draft")?.to_string());
                    data["reviewRequired"] = json!(row.try_get::<i8, _>("approval_required")? == 1);
                    data["expiresAt"] = json!(timestamp(row.try_get("expires_at")?));
                } else {
                    data["version"] = json!(row.try_get::<i64, _>("version")?.to_string());
                    data["generation"] = json!(row.try_get::<i64, _>("generation")?.to_string());
                }
            }
        }
        items.push(data);
    }
    let mut data = envelope(items, p, n, total);
    data["generation"] = json!(current.to_string());
    data["rights"] = json!(rights);
    Ok(data)
}
