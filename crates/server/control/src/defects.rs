//! Defects reference an immutable failed execution. A retest is additional evidence.
use super::*;
use auth::Access;
use veriq_assets::{Attachment, Attachments};
mod query_views;
pub(super) use query_views::repair;

// Defects and assistant turns accept ten 10 MiB files. Bound concurrent
// buffering separately from the connection pools, before reading the body.
pub(super) const LIMIT: usize = 10 * 4 * (10usize * 1024 * 1024).div_ceil(3) + 256 * 1024;
pub(super) async fn upload(state: State<App>, request: axum::extract::Request) -> Response {
    static INTAKE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let Ok(_permit) = INTAKE.try_acquire() else {
        return Fault(429, "ATTACHMENT_BUSY").render(&id());
    };
    let (parts, body) = request.into_parts();
    match tokio::time::timeout(Duration::from_secs(120), axum::body::to_bytes(body, LIMIT)).await {
        Ok(Ok(body)) => http(state, parts.method, parts.uri, parts.headers, body).await,
        Ok(Err(_)) => Fault(413, "ATTACHMENT_LIMIT").render(&id()),
        Err(_) => Fault(408, "ATTACHMENT_TIMEOUT").render(&id()),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Create {
    request_id: Uuid,
    title: String,
    description: String,
    #[serde(default)]
    issue_key: String,
    #[serde(default, deserialize_with = "required_when_present")]
    manual_execution_id: Option<Uuid>,
    #[serde(default, deserialize_with = "required_when_present")]
    case_execution_id: Option<Uuid>,
    #[serde(default)]
    attachments: Vec<attachment_uploads::Upload<Attachment>>,
}
fn valid(s: &str, max: usize) -> bool {
    !s.trim().is_empty() && s.chars().count() <= max && !s.contains('\0')
}
fn key(s: &str) -> bool {
    s.is_empty() || valid(s, 100) && !s.chars().any(char::is_control)
}
fn prepare(c: Create, attachments: Vec<Attachment>) -> Result<(Create, Attachments, Vec<u8>)> {
    checked(
        !c.request_id.is_nil()
            && valid(&c.title, 200)
            && valid(&c.description, 8000)
            && key(&c.issue_key)
            && (c.manual_execution_id.is_some() != c.case_execution_id.is_some())
            && c.manual_execution_id
                .or(c.case_execution_id)
                .is_some_and(|v| !v.is_nil()),
        INVALID,
    )?;
    let files = Attachments::prepare(attachments)?;
    let hashes = files
        .entries()
        .map(|(name, bytes)| (name, hex::encode(digest(bytes))))
        .collect::<Vec<_>>();
    let hash = digest(veriq_crypto::canonical_json(json!([
        c.title,
        c.description,
        c.issue_key,
        c.manual_execution_id,
        c.case_execution_id,
        hashes
    ])));
    Ok((c, files, hash.to_vec()))
}

pub(super) async fn create(r: &Request<'_>, prior: &Access, wid: &str) -> Result<Response> {
    let raw = r.body.to_vec();
    let mut input: Create = tokio::task::spawn_blocking(move || parse(&raw))
        .await
        .map_err(|_| BUSY)??;
    let attachments = attachment_uploads::resolve(
        r,
        prior,
        attachment_uploads::Purpose::Defect,
        std::mem::take(&mut input.attachments),
    )
    .await?;
    let (input, files, hash) = tokio::task::spawn_blocking(move || prepare(input, attachments))
        .await
        .map_err(|_| BUSY)??;
    r.recheck().await?;
    let mut tx = r.app.pool.begin().await?;
    let uid = auth::actor(&mut tx, r).await?;
    let a = auth::access(&mut tx, uid, wid).await?;
    checked(a.edit && a.w == prior.w && uid == prior.uid, FORBIDDEN)?;
    let request = input.request_id.to_string();
    query("INSERT INTO veriq_defect_details(workspace_id,request_id,input_hash,description,issue_key,created_by,\
            updated_by)
        VALUES(?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE id=id")
        .bind(a.w).bind(&request).bind(&hash).bind(input.description).bind(input.issue_key).bind(uid).bind(uid)
        .execute(&mut *tx).await?;
    let receipt=query("SELECT s.id,s.input_hash,d.public_id FROM veriq_defect_details s
        LEFT JOIN veriq_defects d ON d.workspace_id=s.workspace_id AND d.id=s.defect_id
        WHERE s.workspace_id=? AND s.created_by=? AND s.request_id=? AND s.deleted=0 FOR UPDATE OF s")
        .bind(a.w).bind(uid).bind(&request).fetch_one(&mut *tx).await?;
    checked(
        receipt.try_get::<Vec<u8>, _>("input_hash")? == hash,
        CONFLICT,
    )?;
    let did = if let Some(did) = receipt.try_get::<Option<String>, _>("public_id")? {
        did
    } else {
        let attempt = query_views::attempt(&mut tx, a.w, input.case_execution_id, true).await?;
        let created = veriq_assets::open_defect(
            &mut tx,
            a.w,
            uid,
            input.title,
            input.manual_execution_id,
            attempt,
            files,
        )
        .await?;
        let did = created["id"].as_str().ok_or(BUSY)?;
        let updated = query(
            "UPDATE veriq_defect_details s JOIN veriq_defects d ON d.workspace_id=s.workspace_id \
                AND d.public_id=?
            SET s.defect_id=d.id WHERE s.id=? AND s.workspace_id=? AND s.defect_id IS NULL",
        )
        .bind(did)
        .bind(receipt.try_get::<i64, _>("id")?)
        .bind(a.w)
        .execute(&mut *tx)
        .await?;
        checked(updated.rows_affected() == 1, BUSY)?;
        audit(&mut tx, a.w, &uid.to_string(), "open-defect", did, r.rid).await?;
        did.to_owned()
    };
    let result = query_views::detail(&mut tx, a.w, &did).await?;
    tx.commit().await?;
    Ok(response(result))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Update {
    revision: i64,
    #[serde(default, deserialize_with = "required_when_present")]
    state: Option<String>,
    #[serde(default, deserialize_with = "required_when_present")]
    issue_key: Option<String>,
    #[serde(default, deserialize_with = "required_when_present")]
    retest_execution_id: Option<Uuid>,
    #[serde(default, deserialize_with = "required_when_present")]
    retest_case_execution_id: Option<Uuid>,
}
fn transition(from: &str, to: &str) -> bool {
    matches!(
        (from, to),
        ("OPEN", "IN_PROGRESS" | "READY_FOR_RETEST")
            | ("IN_PROGRESS", "OPEN" | "READY_FOR_RETEST")
            | ("READY_FOR_RETEST", "IN_PROGRESS" | "CLOSED")
            | ("CLOSED", "OPEN")
    )
}
async fn update(db: &mut Db, a: &Access, r: &Request<'_>, id: &str) -> Result<()> {
    checked(a.edit, FORBIDDEN)?;
    let data: Update = parse(r.body)?;
    let has_result = data.retest_execution_id.is_some() || data.retest_case_execution_id.is_some();
    checked(
        data.revision > 0
            && (!has_result
                || data.retest_execution_id.is_none()
                || data.retest_case_execution_id.is_none())
            && data.issue_key.as_deref().is_none_or(key)
            && (data.issue_key.is_some() || data.state.is_some() || has_result),
        INVALID,
    )?;
    let row = query(
        "SELECT id,revision,state FROM veriq_defects WHERE workspace_id=? AND public_id=? AND \
            deleted=0 FOR UPDATE",
    )
    .bind(a.w)
    .bind(id)
    .fetch_one(&mut *db)
    .await?;
    checked(
        row.try_get::<i64, _>("revision")? == data.revision,
        CONFLICT,
    )?;
    let current = row.try_get::<&str, _>("state")?;
    let next = data.state.as_deref().unwrap_or(current);
    checked(
        next == current || transition(current, next),
        Fault(409, "INVALID_DEFECT_TRANSITION"),
    )?;
    let close = next == "CLOSED" && current != "CLOSED";
    checked(
        (!close || has_result) && (!has_result || next == "READY_FOR_RETEST" || close),
        INVALID,
    )?;
    let pk: i64 = row.try_get("id")?;
    let selected = if has_result {
        let attempt = query_views::attempt(db, a.w, data.retest_case_execution_id, false).await?;
        let (link,passed)=veriq_assets::select_retest(db,a.w,a.uid,json!({
            "id":id,"expectedRevision":data.revision,"manualId":data.retest_execution_id,"attemptId":attempt
        })).await?;
        checked(!close || passed, Fault(409, "PASSING_RETEST_REQUIRED"))?;
        Some(link)
    } else {
        None
    };
    // Defects from the Agent or the command API can predate the console receipt.
    query("INSERT INTO veriq_defect_details(workspace_id,request_id,input_hash,defect_id,description,issue_key,
        selected_retest,created_by,updated_by)
        VALUES(?,?,?,?,'','',(SELECT MAX(id) FROM veriq_retests WHERE workspace_id=? AND defect_id=? AND deleted=0),?,?)
        ON DUPLICATE KEY UPDATE id=id")
        .bind(a.w).bind(format!("initial-{id}")).bind(digest(id)).bind(pk)
        .bind(a.w).bind(pk).bind(a.uid).bind(a.uid).execute(&mut *db).await?;
    query("UPDATE veriq_defect_details SET issue_key=COALESCE(?,issue_key),selected_retest=IF(?,NULL,COALESCE(?,\
            selected_retest)),updated_by=?
        WHERE workspace_id=? AND defect_id=?")
        .bind(data.issue_key).bind(next!=current&&matches!(next,"OPEN"|"IN_PROGRESS")).bind(selected)
        .bind(a.uid).bind(a.w).bind(pk).execute(&mut *db).await?;
    query(
        "UPDATE veriq_defects SET state=?,revision=revision+1,updated_by=? WHERE workspace_id=? AND id=?",
    )
    .bind(next)
    .bind(a.uid)
    .bind(a.w)
    .bind(pk)
    .execute(&mut *db)
    .await?;
    audit(db, a.w, &a.uid.to_string(), "defect.update", id, r.rid).await?;
    Ok(())
}
pub(super) async fn handle(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    tail: &[&str],
) -> Result<Response> {
    match (r.method, tail) {
        ("GET", []) => return Ok(response(query_views::list(db, a.w, r.query).await?)),
        ("GET", ["execution-options"]) => {
            return Ok(response(query_views::options(db, a.w, r.query).await?));
        }
        _ => checked(r.query.is_empty(), INVALID)?,
    }
    match (r.method, tail) {
        ("GET" | "PATCH", [id]) => {
            if r.method == "PATCH" {
                update(db, a, r, id).await?;
            }
            Ok(response(query_views::detail(db, a.w, id).await?))
        }
        ("GET", [id, "attachments", file]) => {
            checked(a.download, FORBIDDEN)?;
            let (_, bytes) = veriq_assets::attachment(
                db,
                a.w,
                a.uid,
                Uuid::parse_str(id).map_err(|_| INVALID)?,
                Uuid::parse_str(file).map_err(|_| INVALID)?,
            )
            .await?;
            audit(db, a.w, &a.uid.to_string(), "defect.download", file, r.rid).await?;
            attachment_response(bytes).await
        }
        _ => Err(MISSING),
    }
}
