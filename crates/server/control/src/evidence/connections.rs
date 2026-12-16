//! Only expose public settings to administrators. Retaining an existing
//! credential requires the same operator-approved destination and principal.
use super::*;
use auth::Access;
use veriq_assets::DatabasePolicy;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Filter {
    page: Option<i64>,
    size: Option<i64>,
    kind: Option<String>,
    group: Option<String>,
    #[serde(default)]
    q: String,
    #[serde(default)]
    sort: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Write {
    name: String,
    enabled: bool,
    kind: String,
    settings: Value,
    #[serde(default, deserialize_with = "required_when_present")]
    revision: Option<i64>,
    #[serde(default, deserialize_with = "required_when_present")]
    secret: Option<Option<String>>,
}
fn dto(row: &MySqlRow) -> Value {
    json!({"id":row.get::<String,_>("public_id"),"name":row.get::<String,_>("name"),
 "kind":row.get::<String,_>("kind"),"revision":row.get::<i64,_>("revision"),"enabled":row.get::<i8,_>("enabled")==1,
 "settings":row.get::<Value,_>("settings"),"credentialConfigured":row.get::<i64,_>("configured")==1})
}
const PROJECTION: &str = "public_id,name,kind,revision,enabled,settings,CAST(sealed_secret IS NOT NULL AS SIGNED) AS configured";
async fn list(db: &mut Db, w: i64, raw: &str) -> Result<Response> {
    let f: Filter = serde_urlencoded::from_str(raw).map_err(|_| INVALID)?;
    checked(
        matches!(
            (f.group.as_deref(), f.kind.as_deref()),
            (Some("LOG"), None)
                | (
                    None,
                    None | Some("DATABASE" | "GIT" | "LOCAL" | "SSH" | "ELK")
                )
        ),
        INVALID,
    )?;
    let order = collection::order(
        &f.sort,
        &[
            ("kind", "kind"),
            ("createdAt", "created_at"),
            ("enabled", "enabled"),
        ],
        "id DESC",
    )?;
    let (page, size) = collection::pagination(f.page, f.size, &f.q)?;
    let filter = "FROM evidence_connections WHERE workspace_id=? AND deleted=0 AND (? IS NULL OR kind=?) AND (? IS NULL OR kind IN ('SSH','LOCAL','ELK')) AND LOCATE(LOWER(?),LOWER(name))>0";
    let total: i64 = query_scalar(&format!("SELECT COUNT(*) {filter}"))
        .bind(w)
        .bind(&f.kind)
        .bind(&f.kind)
        .bind(&f.group)
        .bind(f.q.trim())
        .fetch_one(&mut *db)
        .await?;
    let rows = query(&format!(
        "SELECT {PROJECTION} {filter} ORDER BY {order} LIMIT ? OFFSET ?"
    ))
    .bind(w)
    .bind(&f.kind)
    .bind(&f.kind)
    .bind(&f.group)
    .bind(f.q.trim())
    .bind(size)
    .bind((page - 1) * size)
    .fetch_all(db)
    .await?;
    Ok(response(collection::envelope(
        rows.iter().map(dto).collect(),
        page,
        size,
        total,
    )))
}
async fn write(
    db: &mut Db,
    a: &Access,
    r: &Request<'_>,
    wid: &str,
    existing: Option<&str>,
) -> Result<Response> {
    let edit: Write = parse(r.body)?;
    let name = edit.name.trim();
    checked(
        r.query.is_empty()
            && !name.is_empty()
            && name.chars().count() <= 200
            && !name.chars().any(char::is_control)
            && edit.revision.is_some() == existing.is_some(),
        INVALID,
    )?;
    let key = existing.map_or_else(id, str::to_owned);
    let mut previous = None;
    if existing.is_some() {
        let old=query("SELECT kind,revision,settings,sealed_secret FROM evidence_connections WHERE workspace_id=? AND public_id=? AND deleted=0 FOR UPDATE")
        .bind(a.w).bind(&key).fetch_one(&mut *db).await?;
        checked(edit.kind == old.get::<String, _>("kind"), INVALID)?;
        checked(
            edit.revision == Some(old.get("revision")),
            Fault(409, "EVIDENCE_CONNECTION_CONFLICT"),
        )?;
        previous = Some((
            old.get::<Value, _>("settings"),
            old.get::<Option<Vec<u8>>, _>("sealed_secret"),
        ));
    }
    let disabling = !edit.enabled
        && edit.secret.is_none()
        && previous.as_ref().is_some_and(|p| p.0 == edit.settings);
    let sealed = if disabling {
        previous.and_then(|p| p.1)
    } else if edit.kind != "DATABASE" {
        destinations::validate(&edit.kind, &edit.settings)?;
        let needed = destinations::secret_required(&edit.kind, &edit.settings);
        match edit.secret {
            Some(Some(secret)) => {
                checked(
                    needed && !secret.trim().is_empty() && secret.len() <= 16384,
                    INVALID,
                )?;
                if edit.kind != "SSH" && edit.settings["auth"] != "SSH_KEY" {
                    checked(!secret.chars().any(char::is_control), INVALID)?;
                }
                Some(veriq_assets::seal_connection(a.w, &key, &secret)?)
            }
            Some(None) => {
                checked(!needed, INVALID)?;
                None
            }
            None if needed => {
                let (settings, sealed) = previous.ok_or(INVALID)?;
                checked(
                    destinations::same_recipient(&settings, &edit.settings),
                    INVALID,
                )?;
                Some(sealed.ok_or(INVALID)?)
            }
            None => {
                checked(previous.is_none_or(|p| p.1.is_none()), INVALID)?;
                None
            }
        }
    } else {
        let policy = DatabasePolicy::parse(&edit.settings)?;
        policy.approved(wid)?;
        environment(db, a.w, &policy).await?;
        if let Some(value) = edit.secret {
            let secret = value.ok_or(INVALID)?;
            checked(!secret.trim().is_empty() && secret.len() <= 4096, INVALID)?;
            Some(veriq_assets::seal_connection(a.w, &key, &secret)?)
        } else {
            let (old, secret) = previous.ok_or(INVALID)?;
            checked(
                DatabasePolicy::parse(&old)?.destination(wid) == policy.destination(wid),
                INVALID,
            )?;
            Some(secret.ok_or(INVALID)?)
        }
    };
    if edit.enabled && edit.kind != "DATABASE" {
        destinations::authorize(wid, &edit.kind, &edit.settings)?;
    }
    if existing.is_some() {
        query("UPDATE evidence_connections SET name=?,enabled=?,settings=?,revision=revision+1,sealed_secret=?,updated_by=? WHERE workspace_id=? AND public_id=? AND deleted=0")
    .bind(name).bind(edit.enabled).bind(&edit.settings).bind(sealed).bind(a.uid).bind(a.w).bind(&key).execute(&mut *db).await?;
    } else {
        query("INSERT INTO evidence_connections(workspace_id,public_id,kind,name,revision,enabled,settings,sealed_secret,created_by,updated_by) VALUES(?,?,?,?,1,?,?,?,?,?)")
    .bind(a.w).bind(&key).bind(&edit.kind).bind(name).bind(edit.enabled).bind(&edit.settings).bind(sealed).bind(a.uid).bind(a.uid).execute(&mut *db).await?;
    }
    audit(
        db,
        a.w,
        &a.uid.to_string(),
        "evidence.connection.write",
        &key,
        r.rid,
    )
    .await?;
    let result = query(&format!(
        "SELECT {PROJECTION} FROM evidence_connections WHERE workspace_id=? AND public_id=?"
    ))
    .bind(a.w)
    .bind(&key)
    .fetch_one(db)
    .await?;
    let status = if existing.is_some() {
        StatusCode::OK
    } else {
        StatusCode::CREATED
    };
    Ok((status, Json(dto(&result))).into_response())
}

async fn environment(db: &mut Db, w: i64, p: &DatabasePolicy) -> Result<()> {
    query("SELECT id FROM authoring_resources WHERE workspace_id=? AND public_id=? AND kind='ENVIRONMENT' AND archived=0 AND deleted=0 FOR SHARE")
  .bind(w).bind(p.environment_id.to_string()).fetch_optional(db).await?.ok_or(INVALID)?;
    Ok(())
}
pub(super) async fn refresh(db: &mut Db, r: &Request<'_>, a: &Access, wid: &str) -> Result<Access> {
    let uid = auth::actor(db, r).await?;
    let now = auth::access(db, uid, wid).await?;
    checked(uid == a.uid && a.w == now.w, FORBIDDEN)?;
    Ok(now)
}
async fn check_target(db: &mut Db, a: &Access, wid: &str, key: &str) -> Result<(i64, MySqlRow)> {
    checked(a.workspace, FORBIDDEN)?;
    let row=query("SELECT kind,settings,revision,sealed_secret FROM evidence_connections WHERE workspace_id=? AND public_id=? AND enabled=1 AND deleted=0 FOR SHARE")
    .bind(a.w).bind(key).fetch_one(&mut *db).await?;
    if row.get::<String, _>("kind") == "DATABASE" {
        let p = DatabasePolicy::parse(&row.get("settings"))?;
        p.approved(wid)?;
        environment(db, a.w, &p).await?;
    } else {
        destinations::authorize(wid, &row.get::<String, _>("kind"), &row.get("settings"))?;
    }
    Ok((row.get("revision"), row))
}
pub(crate) async fn handle(
    r: &Request<'_>,
    a: &Access,
    wid: &str,
    tail: &[&str],
) -> Result<Response> {
    checked(a.workspace, FORBIDDEN)?;
    let mut tx = r.app.pool.begin().await?;
    let now = refresh(&mut tx, r, a, wid).await?;
    checked(now.workspace, FORBIDDEN)?;
    let result = match (r.method, tail) {
        ("GET", []) => list(&mut tx, a.w, r.query).await?,
        ("POST", []) => write(&mut tx, a, r, wid, None).await?,
        ("PUT", [key]) => write(&mut tx, a, r, wid, Some(key)).await?,
        ("POST", [key, "check"]) if r.query.is_empty() => {
            checked(parse::<Value>(r.body)? == json!({}), INVALID)?;
            let (revision, row) = check_target(&mut tx, a, wid, key).await?;
            tx.commit().await?;
            let settings = row.get::<Value, _>("settings");
            let kind = row.get::<String, _>("kind");
            let sealed = row.get::<Option<Vec<u8>>, _>("sealed_secret");
            let value = if kind == "DATABASE" {
                let p = DatabasePolicy::parse(&settings)?;
                tokio::time::timeout(
                    Duration::from_secs(6),
                    p.read(a.w, wid, key, sealed.as_deref().ok_or(INVALID)?, None),
                )
                .await
                .map_err(|_| BUSY)??
            } else {
                let capture = tokio::time::timeout(
                    Duration::from_secs(20),
                    collectors::capture(a.w, wid, key, &kind, &settings, sealed.as_deref(), None),
                )
                .await
                .map_err(|_| BUSY)??;
                if kind == "GIT" {
                    json!({"status":"OK","commit":capture.data["commit"]})
                } else {
                    json!({"status":"OK"})
                }
            };
            r.recheck().await?;
            tx = r.app.pool.begin().await?;
            let now = refresh(&mut tx, r, a, wid).await?;
            checked(
                check_target(&mut tx, &now, wid, key).await?.0 == revision,
                CONFLICT,
            )?;
            audit(
                &mut tx,
                a.w,
                &a.uid.to_string(),
                "evidence.connection.check",
                key,
                r.rid,
            )
            .await?;
            response(value)
        }
        _ => return Err(MISSING),
    };
    tx.commit().await?;
    Ok(result)
}
