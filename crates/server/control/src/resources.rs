//! Workspace authoring headers, immutable draft revisions and editor reads.
use super::*;
use auth::Access;
pub(crate) mod compiler;
pub(crate) mod copies;
mod directory;
pub(crate) mod execution;
pub(crate) mod http_preview;
pub(crate) mod publication;
pub(super) mod snapshot;
pub(crate) mod sources;
pub(crate) mod trials;

pub(super) const KINDS: [&str; 8] = [
    "CASE",
    "ELEMENT_CATALOG",
    "ASSERTION",
    "DATASET",
    "FLOW",
    "FIXTURE",
    "SUITE",
    "ENVIRONMENT",
];
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Create {
    kind: String,
    key: String,
    name: String,
    content: Value,
    #[serde(default, deserialize_with = "required_when_present")]
    client_draft_id: Option<Uuid>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Save {
    revision: i64,
    content: Value,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Update {
    name: String,
    #[serde(default, deserialize_with = "required_when_present")]
    archived: Option<bool>,
}

fn may_edit(a: &Access, kind: &str) -> Result<()> {
    checked(
        if kind == "ENVIRONMENT" {
            a.environment
        } else {
            a.edit
        },
        FORBIDDEN,
    )
}
fn valid_name(name: &str) -> bool {
    !name.trim().is_empty() && name.chars().count() <= 200 && !name.chars().any(char::is_control)
}
pub(super) use veriq_assets::valid_resource_key as valid_key;

pub(super) fn valid_reference(key: &str) -> bool {
    (1..=160).contains(&key.len())
        && key.bytes().enumerate().all(|(i, c)| {
            c.is_ascii_alphabetic()
                || c == b'_'
                || (i > 0 && (c.is_ascii_digit() || matches!(c, b'.' | b'-')))
        })
}
struct Header {
    key: String,
    name: String,
    request: Option<String>,
}
pub(super) struct Submission {
    header: Option<Header>,
    revision: i64,
    kind: String,
    content: Value,
    hash: Vec<u8>,
}
async fn validate(r: &Request<'_>, a: &Access, create: bool) -> Result<Submission> {
    checked(
        r.query.is_empty() && r.body.len() <= 12 * 1024 * 1024,
        INVALID,
    )?;
    let (header, revision, kind, content) = if create {
        let Create {
            kind,
            key,
            name,
            content,
            client_draft_id,
        } = parse(r.body)?;
        checked(
            valid_name(&name) && valid_key(&key) && client_draft_id.is_none_or(|id| !id.is_nil()),
            INVALID,
        )?;
        (
            Some(Header {
                key,
                name,
                request: client_draft_id.map(|v| v.to_string()),
            }),
            0,
            kind,
            content,
        )
    } else {
        let Save { revision, content } = parse(r.body)?;
        checked(revision > 0, INVALID)?;
        (
            None,
            revision,
            content["kind"].as_str().ok_or(INVALID)?.to_owned(),
            content,
        )
    };
    checked(KINDS.contains(&kind.as_str()), INVALID)?;
    may_edit(a, &kind)?;
    let (content, hash) = veriq_assets::validate_draft(kind.clone(), content)
        .await
        .map_err(|e| match e.code {
            "SCHEMA_UNAVAILABLE" => BUSY,
            "VALIDATION_BUSY" => Fault(429, "VALIDATION_BUSY"),
            _ => INVALID,
        })?;
    Ok(Submission {
        header,
        revision,
        kind,
        content,
        hash,
    })
}

async fn create(
    db: &mut Db,
    a: &Access,
    header: Header,
    kind: &str,
    hash: &[u8],
) -> Result<(i64, String, bool)> {
    let rid = id();
    let fingerprint = digest(veriq_crypto::canonical_json(json!([
        kind,
        header.key,
        header.name,
        hex::encode(hash)
    ])));
    query("INSERT INTO veriq_authoring_resources(workspace_id,public_id,resource_key,name,kind,request_id,\
            request_hash,created_by,updated_by)
        VALUES(?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE id=id")
        .bind(a.w).bind(&rid).bind(&header.key).bind(header.name).bind(kind).bind(&header.request).bind(&fingerprint)
        .bind(a.uid).bind(a.uid).execute(&mut *db).await?;
    let row=query("SELECT id,public_id,request_id,request_hash,created_by FROM veriq_authoring_resources WHERE \
            workspace_id=? AND resource_key=? AND deleted=0 FOR UPDATE")
        .bind(a.w).bind(header.key).fetch_optional(db).await?.ok_or(CONFLICT)?;
    let public: String = row.try_get("public_id")?;
    let inserted = public == rid;
    checked(
        inserted
            || (header.request.is_some()
                && row.try_get::<Option<String>, _>("request_id")? == header.request
                && row.try_get::<i64, _>("created_by")? == a.uid
                && row.try_get::<Vec<u8>, _>("request_hash")? == fingerprint),
        CONFLICT,
    )?;
    Ok((row.try_get("id")?, public, inserted))
}

pub(super) async fn locked(db: &mut Db, a: &Access, rid: &str) -> Result<MySqlRow> {
    let row = query(
        "SELECT id,kind,archived,resource_key,name FROM veriq_authoring_resources WHERE \
            workspace_id=? AND public_id=? AND deleted=0 FOR UPDATE",
    )
    .bind(a.w)
    .bind(rid)
    .fetch_one(db)
    .await?;
    may_edit(a, row.try_get("kind")?)?;
    Ok(row)
}

async fn draft(db: &mut Db, a: &Access, rid: &str) -> Result<Response> {
    let row=query("SELECT d.revision,d.document_hash,d.content,d.created_at FROM veriq_authoring_drafts d JOIN \
            veriq_authoring_resources r ON d.workspace_id=r.workspace_id AND d.resource_id=r.id
        WHERE r.workspace_id=? AND r.public_id=? AND r.deleted=0 AND d.deleted=0 ORDER BY d.revision DESC LIMIT 1")
        .bind(a.w).bind(rid).fetch_one(db).await?;
    let content: Value = row.try_get("content")?;
    let draft = json!({
        "resourceId": rid,
        "revision": row.try_get::<i64,_>("revision")?,
        "documentHash": hex::encode(row.try_get::<Vec<u8>,_>("document_hash")?),
        "content":content,"updatedAt":timestamp(row.try_get("created_at")?)});
    Ok(response(draft))
}
pub(super) async fn save(
    r: &Request<'_>,
    wid: &str,
    prior: &Access,
    tail: &[&str],
) -> Result<Response> {
    let fresh = tail.is_empty();
    let submission = validate(r, prior, fresh).await?;
    r.recheck().await?;
    let mut tx = r.app.pool.begin().await?;
    let uid = auth::actor(&mut tx, r).await?;
    let a = auth::access(&mut tx, uid, wid).await?;
    checked(a.w == prior.w && prior.uid == uid, FORBIDDEN)?;
    let rid = apply(&mut tx, &a, wid, r.rid, tail.first().copied(), submission).await?;
    let mut result = if fresh {
        directory::detail(&mut tx, &a, wid, &rid).await?
    } else {
        draft(&mut tx, &a, &rid).await?
    };
    tx.commit().await?;
    if fresh {
        *result.status_mut() = StatusCode::CREATED;
    }
    Ok(result)
}

// Used by editor saves and explicit reviews. No external I/O in this transaction.
pub(super) async fn apply(
    db: &mut Db,
    a: &Access,
    wid: &str,
    request_id: &str,
    target: Option<&str>,
    submission: Submission,
) -> Result<String> {
    let Submission {
        header,
        kind,
        content,
        revision,
        hash,
    } = submission;
    let fresh = header.is_some();
    let uid = a.uid;
    may_edit(a, &kind)?;
    if kind == "DATASET" && content["document"]["source"]["kind"] == "HTTP" {
        checked(veriq_settings::lock_current(db).await, CONFLICT)?;
    }
    veriq_assets::execution::files::validate(db, a.w, &content).await?;
    let (pk, rid, write) = if let Some(header) = header {
        checked(
            kind != "CASE" || content["document"]["caseKey"] == header.key,
            INVALID,
        )?;
        create(db, a, header, &kind, &hash).await?
    } else {
        let rid = target.ok_or(INVALID)?;
        let row = locked(db, a, rid).await?;
        let pk: i64 = row.try_get("id")?;
        checked(!row.try_get::<bool, _>("archived")?, CONFLICT)?;
        checked(
            row.try_get::<String, _>("kind")? == kind
                && (kind != "CASE"
                    || content["document"]["caseKey"]
                        == row.try_get::<String, _>("resource_key")?),
            INVALID,
        )?;
        let current: i64 = query_scalar(
            "SELECT revision FROM veriq_authoring_drafts WHERE workspace_id=? AND \
                resource_id=? ORDER BY revision DESC LIMIT 1 FOR UPDATE",
        )
        .bind(a.w)
        .bind(pk)
        .fetch_one(&mut *db)
        .await?;
        checked(current == revision, Fault(409, "REVISION_CONFLICT"))?;
        (pk, rid.to_string(), true)
    };
    if write {
        environment_identity::pins(db, a.w, wid, &content, true).await?;
        snapshot::dependencies(db, a.w, pk, &content, true).await?;
        query("INSERT INTO veriq_authoring_drafts(workspace_id,resource_id,revision,content,document_hash,\
                created_by,updated_by) VALUES(?,?,?,?,?,?,?)")
            .bind(a
                .w)
            .bind(pk)
            .bind(revision
                .checked_add(1)
                .ok_or(INVALID)?)
            .bind(content)
            .bind(hash)
            .bind(uid)
            .bind(uid)
            .execute(&mut *db).await?;
        audit(
            db,
            a.w,
            &uid.to_string(),
            if fresh {
                "resource.create"
            } else {
                "resource.save"
            },
            &rid,
            request_id,
        )
        .await?;
    }

    Ok(rid)
}
pub(super) async fn generated(
    content: Value,
    new: Option<(String, String)>,
    revision: i64,
) -> Result<Submission> {
    let mut content = content;
    if let Some((key, _)) = &new {
        checked(content["document"].is_object(), INVALID)?;
        content["document"]["caseKey"] = json!(key);
    }
    reviewed("CASE".into(), content, new, revision).await
}

pub(super) async fn reviewed(
    kind: String,
    content: Value,
    new: Option<(String, String)>,
    revision: i64,
) -> Result<Submission> {
    let header = if let Some((key, name)) = new {
        checked(
            valid_key(&key) && valid_name(&name) && name.chars().count() <= 160,
            INVALID,
        )?;
        checked(
            kind != "CASE" || content["document"]["caseKey"] == key,
            INVALID,
        )?;
        Some(Header {
            key,
            name,
            request: None,
        })
    } else {
        None
    };
    let (content, hash) = veriq_assets::validate_draft(kind.clone(), content).await?;
    Ok(Submission {
        kind,
        header,
        revision,
        content,
        hash,
    })
}

pub(super) async fn handle(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    wid: &str,
    tail: &[&str],
) -> Result<Response> {
    match (r.method, tail) {
        ("GET", []) => directory::list(db, r, a, wid).await,
        ("GET", [rid]) if r.query.is_empty() => directory::detail(db, a, wid, rid).await,
        ("GET", [rid, "dependents"]) => directory::dependents(db, r, a, wid, rid).await,
        ("GET", [rid, "draft"]) if r.query.is_empty() => draft(db, a, rid).await,
        ("GET", [rid, "versions"]) => publication::history(db, r, a, wid, rid, None).await,
        ("GET", [rid, "versions", vid]) if r.query.is_empty() => {
            publication::history(db, r, a, wid, rid, Some(vid)).await
        }
        ("GET", [rid, "validation-preview"]) if r.query.is_empty() => {
            publication::preview(db, a, wid, rid).await
        }
        ("POST", [rid, "validate"]) if r.query.is_empty() => {
            publication::enqueue(db, r, a, wid, rid).await
        }
        ("PATCH", [rid]) => {
            let Update { name, archived } = parse(r.body)?;
            checked(valid_name(&name) && r.query.is_empty(), INVALID)?;
            let row = locked(db, a, rid).await?;
            query("UPDATE veriq_authoring_resources SET name=?,archived=COALESCE(?,archived),updated_by=? WHERE \
                    id=? AND workspace_id=?")
                .bind(name)
                .bind(archived)
                .bind(a
                    .uid)
                .bind(row
                    .try_get::<i64,_>("id")?)
                .bind(a
                    .w)
                .execute(&mut *db).await?;
            audit(db, a.w, &a.uid.to_string(), "resource.update", rid, r.rid).await?;
            directory::detail(db, a, wid, rid).await
        }
        _ => Err(MISSING),
    }
}
