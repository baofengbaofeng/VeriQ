use super::*;
use std::collections::BTreeMap;
mod editor;
mod list;

const RIGHTS: &[&str] = &["view", "edit", "approve", "publish", "revoke", "rollback"];

async fn permissions(db: &mut Db, uid: i64) -> Result<Vec<String>> {
    let Ok(raw) = std::env::var("VERIQ_CONFIG_ROLES") else {
        checked(std::env::var_os("VERIQ_CONFIG_ROLES").is_none(), FORBIDDEN)?;
        return Ok(RIGHTS.iter().map(|s| s.to_string()).collect());
    };
    let mut grants: BTreeMap<String, Vec<String>> =
        serde_json::from_str(&raw).map_err(|_| FORBIDDEN)?;
    let account: String =
        query_scalar("SELECT public_id FROM veriq_accounts WHERE id=? AND deleted=0 FOR SHARE")
            .bind(uid)
            .fetch_one(db)
            .await?;
    let rights = grants.remove(&account).ok_or(FORBIDDEN)?;
    checked(
        rights.iter().all(|s| RIGHTS.contains(&s.as_str())),
        FORBIDDEN,
    )?;
    Ok(rights)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Change {
    action: String,
    group: String,
    expected_revision: String,
    request_id: Uuid,
    reason: String,
    #[serde(default, deserialize_with = "required_when_present")]
    candidate: Option<String>,
    #[serde(default, deserialize_with = "required_when_present")]
    proposal_id: Option<Uuid>,
    #[serde(default, deserialize_with = "required_when_present")]
    proposal_revision: Option<String>,
    #[serde(default, deserialize_with = "required_when_present")]
    version: Option<String>,
    #[serde(default, deserialize_with = "required_when_present")]
    profile: Option<Value>,
    #[serde(default, deserialize_with = "required_when_present")]
    label: Option<String>,
}

fn number(s: &str) -> Result<i64> {
    let n = s.parse::<i64>().map_err(|_| INVALID)?;
    checked(n >= 0 && n.to_string() == s, INVALID)?;
    Ok(n)
}
impl Change {
    fn check(&self, rights: &[String]) -> Result<()> {
        let (right, candidate, proposal, version) = match self.action.as_str() {
            "draft" => ("edit", true, false, false),
            "configure" | "migrate" | "validate" => ("edit", false, false, false),
            "submit" | "cancel" => ("edit", false, true, false),
            "approve" | "reject" => ("approve", false, true, false),
            "publish" => ("publish", false, true, false),
            "rollback" => ("rollback", false, false, true),
            "revoke" => ("revoke", false, false, false),
            _ => return Err(INVALID),
        };
        checked(rights.iter().any(|s| s == right), FORBIDDEN)?;
        checked(
            GROUPS.contains(&self.group.as_str())
                && !self.reason.trim().is_empty()
                && self.reason.chars().count() <= 320
                && !self.reason.chars().any(char::is_control)
                && !self.request_id.is_nil()
                && self.proposal_id.is_none_or(|id| !id.is_nil())
                && self.candidate.is_some() == candidate
                && self.proposal_id.is_some() == proposal
                && self.proposal_revision.is_some() == proposal
                && self.version.is_some() == version,
            INVALID,
        )?;
        checked(
            self.profile.is_some() == matches!(self.action.as_str(), "configure" | "validate")
                && self.label.is_some() == matches!(self.action.as_str(), "configure" | "migrate")
                && self.label.as_ref().is_none_or(|s| {
                    !s.trim().is_empty()
                        && s.chars().count() <= 80
                        && !s.chars().any(char::is_control)
                }),
            INVALID,
        )?;
        number(&self.expected_revision)?;
        if let Some(s) = &self.proposal_revision {
            checked(number(s)? > 0, INVALID)?;
        }
        if let Some(s) = &self.version {
            checked(number(s)? > 0, INVALID)?;
        }
        Ok(())
    }
}

pub(crate) async fn handle(r: &Request<'_>) -> Result<Response> {
    checked(
        r.employee.is_none() && !r.headers.contains_key("authorization"),
        FORBIDDEN,
    )?;
    let mut tx = r.app.pool.begin().await?;
    let uid = auth::actor(&mut tx, r).await?;
    employees::admin(&mut tx, uid).await?;
    let rights = permissions(&mut tx, uid).await?;
    checked(rights.iter().any(|s| s == "view"), FORBIDDEN)?;
    let reply = match r.method {
        "GET" => {
            checked(r.body.is_empty(), INVALID)?;
            list::read(&mut tx, uid, r.query, rights).await?
        }
        "POST" => {
            checked(r.query.is_empty() && r.body.len() <= 1_048_576, INVALID)?;
            let body: Value = parse(r.body)?;
            if matches!(body["action"].as_str(), Some("inspect" | "probe")) {
                checked(r.body.len() <= 4096, INVALID)?;
                let result = editor::read(&mut tx, parse(r.body)?, &rights).await?;
                tx.commit().await?;
                return Ok(response(match result {
                    editor::ReadResult::Data(data) => data,
                    editor::ReadResult::Target(host, port) => editor::probe(host, port).await?,
                }));
            }
            let change: Change = parse(r.body)?;
            change.check(&rights)?;
            checked(change.profile.is_some() || r.body.len() <= 4096, INVALID)?;
            let canonical = veriq_crypto::canonical_json(body);
            let fingerprint = if change.profile.is_some() {
                veriq_assets::config_fingerprint(canonical.as_bytes())?
            } else {
                digest(canonical)
            };
            apply(&mut tx, uid, change, fingerprint).await?
        }
        _ => return Err(MISSING),
    };
    tx.commit().await?;
    Ok(response(reply))
}

async fn apply(db: &mut Db, uid: i64, c: Change, hash: Vec<u8>) -> Result<Value> {
    let generation: i64 = query_scalar(
        "SELECT generation FROM veriq_config_clock WHERE singleton=1 AND deleted=0 FOR UPDATE",
    )
    .fetch_one(&mut *db)
    .await?;
    let rid = c.request_id.to_string();
    if let Some((prior, result)) = sqlx::query_as::<_, (Vec<u8>, Value)>(
        "SELECT fingerprint,result FROM veriq_config_receipts WHERE created_by=? AND request_key=?",
    )
    .bind(uid)
    .bind(&rid)
    .fetch_optional(&mut *db)
    .await?
    {
        checked(prior == hash, STALE)?;
        return Ok(result);
    }
    let (pk,rev,mut old):(i64,i64,String)=sqlx::query_as("SELECT id,revision,setting FROM veriq_config_groups WHERE group_key=? AND deleted=0 FOR UPDATE")
   .bind(&c.group).fetch_one(&mut *db).await?;
    if rev == 0 {
        old = "deployment".into();
    }
    checked(c.expected_revision == rev.to_string(), STALE)?;
    let mut published = None;
    let mut proposal = None;
    let mut state = "published";
    match c.action.as_str() {
        "draft" | "rollback" | "configure" | "migrate" | "validate" => {
            let value = if matches!(c.action.as_str(), "configure" | "migrate" | "validate") {
                let raw = editor::prepare(db, pk, &c, &old).await?;
                if c.action == "validate" {
                    return Ok(json!({"valid":true}));
                }
                profiles::register(
                    db,
                    pk,
                    &c.group,
                    c.label.as_deref().ok_or(INVALID)?,
                    &raw,
                    true,
                )
                .await?
                .ok_or(PROFILE)?
            } else if let Some(v) = &c.version {
                query_scalar::<_,String>("SELECT setting FROM veriq_config_revisions WHERE group_id=? AND revision=? AND schema_version=1 AND deleted=0")
                .bind(pk).bind(number(v)?).fetch_optional(&mut *db).await?.ok_or(MISSING)?
            } else {
                c.candidate.clone().ok_or(INVALID)?
            };
            profiles::candidate(db, pk, &c.group, &value).await?;
            let required = true;
            let public = id();
            query("INSERT INTO veriq_config_proposals(public_id,group_id,base_revision,candidate,reason,state,approval_required,expires_at,created_by,updated_by)
         VALUES(?,?,?,?,?,'draft',?,UTC_TIMESTAMP(6)+INTERVAL 24 HOUR,?,?)")
          .bind(&public).bind(pk).bind(rev).bind(value).bind(c.reason.trim()).bind(required).bind(uid).bind(uid).execute(&mut *db).await?;
            proposal = Some(public);
            state = "draft";
        }
        "revoke" => {
            published = Some("disabled".to_owned());
        }
        _ => {
            let public = c.proposal_id.ok_or(INVALID)?.to_string();
            let row=query("SELECT candidate,created_by,state,revision,reviewer,approval_required FROM veriq_config_proposals
            WHERE public_id=? AND group_id=? AND base_revision=? AND expires_at>UTC_TIMESTAMP(6) AND deleted=0 FOR UPDATE")
            .bind(&public).bind(pk).bind(rev).fetch_optional(&mut *db).await?.ok_or(STALE)?;
            let current: String = row.try_get("state")?;
            let author: i64 = row.try_get("created_by")?;
            let mut reviewer: i64 = row.try_get("reviewer")?;
            let value: String = row.try_get("candidate")?;
            checked(
                row.try_get::<i64, _>("revision")?.to_string()
                    == c.proposal_revision.ok_or(INVALID)?,
                STALE,
            )?;
            let required = row.try_get::<i8, _>("approval_required")? == 1;
            state = match (c.action.as_str(), current.as_str()) {
                ("submit", "draft") if uid == author => {
                    if required {
                        "pending"
                    } else {
                        "approved"
                    }
                }
                ("cancel", "pending" | "draft" | "approved") if uid == author => "cancelled",
                ("approve" | "reject", "pending") => {
                    checked(uid != author, REVIEW)?;
                    reviewer = uid;
                    if c.action == "approve" {
                        "approved"
                    } else {
                        "rejected"
                    }
                }
                ("publish", "approved") => {
                    for actor in [author, reviewer] {
                        if actor == 0 {
                            continue;
                        }
                        employees::admin(db, actor).await?;
                        checked(query("SELECT a.id FROM veriq_accounts a WHERE a.id=? AND a.deleted=0 AND NOT EXISTS(SELECT 1 FROM veriq_account_security s WHERE s.account_id=a.id AND s.disabled=1 FOR SHARE) FOR SHARE").bind(actor).fetch_optional(&mut *db).await?.is_some(),REVIEW)?;
                        let grants = permissions(db, actor).await?;
                        let required_right = if actor == reviewer { "approve" } else { "edit" };
                        checked(
                            grants.iter().any(|p| p == "view")
                                && grants.iter().any(|p| p == required_right),
                            REVIEW,
                        )?;
                    }
                    checked(reviewer != 0 && reviewer != author, REVIEW)?;
                    profiles::candidate(db, pk, &c.group, &value).await?;
                    published = Some(value);
                    "published"
                }
                _ => return Err(STALE),
            };
            query("UPDATE veriq_config_proposals SET state=?,reviewer=?,revision=revision+1,updated_by=? WHERE public_id=?")
           .bind(state).bind(reviewer).bind(uid).bind(&public).execute(&mut *db).await?;
            proposal = Some(public);
        }
    }
    let mut revision = rev;
    let mut serial = generation;
    if let Some(value) = published {
        revision = rev.checked_add(1).ok_or(BUSY)?;
        serial = generation.checked_add(1).ok_or(BUSY)?;
        query("INSERT INTO veriq_config_revisions(public_id,group_id,revision,setting,digest,reason,created_by,updated_by) VALUES(?,?,?,?,?,?,?,?)")
       .bind(id()).bind(pk).bind(revision).bind(&value).bind(digest(&value)).bind(c.reason.trim()).bind(uid).bind(uid).execute(&mut *db).await?;
        query("UPDATE veriq_config_groups SET revision=?,setting=?,source_mode='database',updated_by=? WHERE id=?")
       .bind(revision).bind(&value).bind(uid).bind(pk).execute(&mut *db).await?;
        query("UPDATE veriq_config_clock SET generation=?,updated_by=? WHERE singleton=1")
            .bind(serial)
            .bind(uid)
            .execute(&mut *db)
            .await?;
        query("INSERT INTO veriq_config_changes(generation,group_id,revision,operation,created_by,updated_by) VALUES(?,?,?,?,?,?)")
       .bind(serial).bind(pk).bind(revision).bind(&c.action).bind(uid).bind(uid).execute(&mut *db).await?;
    }
    employees::audit_change(db, uid, uid, &format!("config.{}", c.action)).await?;
    let result = json!({"group":c.group,"proposalId":proposal,"revision":revision.to_string(),"generation":serial.to_string(),"state":state});
    query("INSERT INTO veriq_config_receipts(request_key,fingerprint,result,created_by,updated_by) VALUES(?,?,?,?,?)")
   .bind(rid).bind(hash).bind(&result).bind(uid).bind(uid).execute(db).await?;
    Ok(result)
}
