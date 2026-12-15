//! The console edits presentation independently of immutable source revisions.
//! Only server-prepared anchors enter the shared asset transaction.
use super::*;
use auth::Access;
mod citations;
mod directory;
pub(super) use directory::options;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Import {
    request_id: Uuid,
    key: String,
    title: String,
    #[serde(default, deserialize_with = "required_when_present")]
    file: Option<Upload>,
    #[serde(default, deserialize_with = "required_when_present")]
    files: Option<Vec<Upload>>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Upload {
    name: String,
    media_type: String,
    data_base64: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Edit {
    expected_revision: i64,
    markdown: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Download {
    attachment_id: Option<Uuid>,
}

fn required_when_present<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    source: D,
) -> std::result::Result<Option<T>, D::Error> {
    T::deserialize(source).map(Some)
}

fn media(name: &str) -> Result<(&'static str, &'static str)> {
    match name
        .rsplit_once('.')
        .ok_or(INVALID)?
        .1
        .to_ascii_lowercase()
        .as_str()
    {
        "txt" => Ok(("MARKDOWN", "text/plain")),
        "md" | "markdown" => Ok(("MARKDOWN", "text/markdown")),
        "xlsx" => Ok((
            "XLSX",
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        )),
        "docx" => Ok((
            "DOCX",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        )),
        "xmind" => Ok(("XMIND", "application/x-xmind")),
        _ => Err(INVALID),
    }
}

impl Import {
    fn input(self) -> Result<Value> {
        checked(
            !self.request_id.is_nil()
                && !self.key.is_empty()
                && self.key.len() <= 160
                && self.key.bytes().enumerate().all(|(i, c)| {
                    c.is_ascii_alphabetic()
                        || c == b'_'
                        || (i > 0 && (c.is_ascii_digit() || matches!(c, b'.' | b'-')))
                })
                && !self.title.trim().is_empty()
                && self.title.chars().count() <= 200
                && !self.title.chars().any(char::is_control),
            INVALID,
        )?;
        let files = match (self.file, self.files) {
            (Some(file), None) => vec![file],
            (None, Some(files)) if (1..=10).contains(&files.len()) => files,
            _ => return Err(INVALID),
        };
        let mut sources = vec![];
        for f in files {
            checked(
                !f.name.contains(['/', '\\'])
                    && !f.name.chars().any(char::is_control)
                    && media(&f.name)?.1 == f.media_type,
                INVALID,
            )?;
            sources.push(json!({"name":f.name,"dataBase64":f.data_base64}));
        }
        Ok(json!({"key":self.key,"title":self.title,"files":sources,"expectedRevision":0}))
    }
}
pub(super) async fn import(r: &Request<'_>, wid: &str, prior: &Access) -> Result<Response> {
    // Large base64 and ZIP input is parsed outside the database pool. Bound
    // concurrent requests before copying input onto the blocking executor.
    static READERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let permit = READERS
        .try_acquire()
        .map_err(|_| Fault(429, "IMPORT_BUSY"))?;
    let bytes = r.body.to_vec();
    let (request, input, hash) = tokio::task::spawn_blocking(move || {
        let _guard = permit;
        let data: Import = parse(&bytes)?;
        let request = data.request_id.to_string();
        let input = data.input()?;
        let hash = digest(veriq_crypto::canonical_json(input.clone()));
        Ok::<_, Fault>((request, input, hash))
    })
    .await
    .map_err(|_| BUSY)??;
    let mut prepared = veriq_assets::prepare(prior.w, "import-requirement", input).await?;
    r.recheck().await?;
    let mut tx = r.app.pool.begin().await?;
    let uid = auth::actor(&mut tx, r).await?;
    let a = auth::access(&mut tx, uid, wid).await?;
    checked(a.w == prior.w && uid == prior.uid && a.edit, FORBIDDEN)?;
    query(
        "INSERT INTO requirement_imports(workspace_id,request_id,input_hash,created_by,updated_by)
        VALUES(?,?,?,?,?) ON DUPLICATE KEY UPDATE id=id",
    )
    .bind(a.w)
    .bind(&request)
    .bind(&hash)
    .bind(uid)
    .bind(uid)
    .execute(&mut *tx)
    .await?;
    let receipt=query("SELECT i.id,i.input_hash,v.public_id FROM requirement_imports i LEFT JOIN asset_versions v ON v.workspace_id=i.workspace_id AND v.id=i.version_id
        WHERE i.workspace_id=? AND i.created_by=? AND i.request_id=? AND i.deleted=0 FOR UPDATE OF i")
        .bind(a.w).bind(uid).bind(request).fetch_one(&mut *tx).await?;
    checked(
        receipt.try_get::<Vec<u8>, _>("input_hash")? == hash,
        CONFLICT,
    )?;
    let did = if let Some(did) = receipt.try_get::<Option<String>, _>("public_id")? {
        did
    } else {
        let key = prepared["request"]["key"].as_str().ok_or(INVALID)?;
        let current:Option<i64>=query_scalar("SELECT revision FROM asset_versions WHERE workspace_id=? AND asset_key=? AND kind='REQUIREMENT' ORDER BY revision DESC LIMIT 1 FOR UPDATE")
            .bind(a.w).bind(key).fetch_optional(&mut *tx).await?;
        prepared["request"]["expectedRevision"] = json!(current.unwrap_or(0));
        let created =
            veriq_assets::dispatch(&mut tx, a.w, uid, "import-requirement", prepared).await?;
        let did = created["id"].as_str().ok_or(BUSY)?.to_owned();
        let updated=query("UPDATE requirement_imports i JOIN asset_versions v ON v.workspace_id=i.workspace_id AND v.public_id=? SET i.version_id=v.id WHERE i.id=? AND i.workspace_id=? AND i.version_id IS NULL")
            .bind(&did).bind(receipt.try_get::<i64,_>("id")?).bind(a.w).execute(&mut *tx).await?;
        checked(updated.rows_affected() == 1, BUSY)?;
        audit(
            &mut tx,
            a.w,
            &uid.to_string(),
            "requirement.import",
            &did,
            r.rid,
        )
        .await?;
        did
    };
    let result = directory::detail(&mut tx, &a, &did).await?;
    tx.commit().await?;
    Ok(result)
}

async fn edit(db: &mut Db, r: &Request<'_>, a: &Access, did: &str) -> Result<Response> {
    let Edit {
        expected_revision,
        markdown,
    } = parse(r.body)?;
    checked(
        expected_revision >= 0
            && !markdown.trim().is_empty()
            && !markdown.contains('\0')
            && markdown.chars().count() <= 65_536,
        INVALID,
    )?;
    let pk:i64=query_scalar("SELECT id FROM asset_versions WHERE workspace_id=? AND public_id=? AND kind='REQUIREMENT' AND deleted=0 FOR UPDATE")
        .bind(a.w).bind(did).fetch_one(&mut *db).await?;
    let current:Option<i64>=query_scalar("SELECT revision FROM requirement_edits WHERE workspace_id=? AND version_id=? ORDER BY revision DESC LIMIT 1 FOR UPDATE")
        .bind(a.w).bind(pk).fetch_optional(&mut *db).await?;
    checked(
        current.unwrap_or(0) == expected_revision,
        Fault(409, "REVISION_CONFLICT"),
    )?;
    query("INSERT INTO requirement_edits(workspace_id,version_id,revision,markdown,created_by,updated_by) VALUES(?,?,?,?,?,?)")
        .bind(a.w).bind(pk).bind(expected_revision.checked_add(1).ok_or(INVALID)?).bind(markdown).bind(a.uid).bind(a.uid).execute(&mut *db).await?;
    audit(db, a.w, &a.uid.to_string(), "requirement.edit", did, r.rid).await?;
    directory::detail(db, a, did).await
}

async fn original(db: &mut Db, r: &Request<'_>, a: &Access, did: &str) -> Result<Response> {
    checked(a.download, FORBIDDEN)?;
    let filter: Download = serde_urlencoded::from_str(r.query).map_err(|_| INVALID)?;
    let attachment = filter.attachment_id.map(|v| v.to_string());
    let row=query("SELECT s.public_id,s.content,JSON_EXTRACT(v.body,CONCAT('$.sources[',s.position_index,'].sha256')) AS hash
         FROM requirement_sources s JOIN asset_versions v ON v.id=s.version_id AND v.workspace_id=s.workspace_id
         WHERE s.workspace_id=? AND v.public_id=? AND v.kind='REQUIREMENT' AND v.deleted=0 AND s.deleted=0
         AND (? IS NULL OR s.public_id=?) ORDER BY s.position_index LIMIT 1")
         .bind(a.w).bind(did).bind(&attachment).bind(attachment.as_ref()).fetch_one(&mut *db).await?;
    let bytes: Vec<u8> = row.try_get("content")?;
    let hash: Value = row.try_get("hash")?;
    let bytes =
        tokio::task::spawn_blocking(move || (hash == hex::encode(digest(&bytes))).then_some(bytes))
            .await
            .map_err(|_| BUSY)?
            .ok_or(Fault(410, "EVIDENCE_CORRUPT"))?;
    audit(
        db,
        a.w,
        &a.uid.to_string(),
        "requirement.download",
        row.try_get("public_id")?,
        r.rid,
    )
    .await?;
    Ok((
        [
            ("content-type", "application/octet-stream"),
            ("content-disposition", "attachment"),
            ("cache-control", "private, no-store"),
            ("x-content-type-options", "nosniff"),
        ],
        bytes,
    )
        .into_response())
}

pub(super) async fn handle(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    tail: &[&str],
) -> Result<Response> {
    if r.method != "GET" {
        checked(a.edit, FORBIDDEN)?;
        checked(r.query.is_empty(), INVALID)?;
    }
    if let Some(id) = tail.first() {
        Uuid::parse_str(id).map_err(|_| INVALID)?;
    }
    match (r.method, tail) {
        ("GET", []) => directory::list(db, r, a).await,
        ("GET", [did]) => {
            checked(r.query.is_empty(), INVALID)?;
            directory::detail(db, a, did).await
        }
        ("PATCH", [did]) => edit(db, r, a, did).await,
        ("GET", [did, "original"]) => original(db, r, a, did).await,
        (_, [did, "case-links", rest @ ..]) => citations::handle(db, r, a, did, rest).await,
        _ => Err(MISSING),
    }
}
