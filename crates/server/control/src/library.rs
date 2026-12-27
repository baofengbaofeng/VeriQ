//! Files remain owned by their original business records. Only reusable execution
//! inputs have a version chain; evidence and temporary upload buffers are excluded.
use super::*;
use auth::Access;
use veriq_assets::execution::files::{PART, metadata};

const REFS: &str = include_str!("library/references.sql");
const CATALOG: &str = include_str!("library/catalog.sql");

pub(super) fn uuid(raw: &str) -> Result<Uuid> {
    let id = Uuid::parse_str(raw).map_err(|_| INVALID)?;
    checked(!id.is_nil() && id.to_string() == raw, INVALID)?;
    Ok(id)
}

#[derive(Deserialize, Default)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct Search {
    page: Option<i64>,
    size: Option<i64>,
    q: String,
    source: String,
    file_type: String,
    uploader: String,
    sort: String,
    reusable: bool,
    unused: bool,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Page {
    page: Option<i64>,
    size: Option<i64>,
}

async fn list(db: &mut Db, a: &Access, raw: &str) -> Result<Response> {
    let f: Search = serde_urlencoded::from_str(raw).map_err(|_| INVALID)?;
    let (page, size) = collection::pagination(f.page, f.size.or(Some(25)), &f.q)?;
    collection::selection(
        &f.source,
        &["STEP_FILE", "LIBRARY", "REQUIREMENT", "DEFECT", "ASSISTANT"],
    )?;
    collection::selection(
        &f.file_type,
        &["image", "text", "document", "archive", "other"],
    )?;
    checked(
        f.uploader.chars().count() <= 254
            && !f.uploader.chars().any(char::is_control)
            && !f.q.chars().any(char::is_control),
        INVALID,
    )?;
    let order = collection::order(
        &f.sort,
        &[("createdAt", "created_at"), ("sizeBytes", "size_bytes")],
        "created_at DESC,file_uuid DESC,origin",
    )?;
    let inputs = a.edit || a.execute;
    let business = a.download && !f.reusable && !f.unused;
    checked(inputs || business, FORBIDDEN)?;
    let stmt=format!("{REFS} {CATALOG}, entries AS (
 SELECT c.*,COALESCE(p.display_name,u.email,'') AS uploader,
 CASE WHEN LOWER(SUBSTRING_INDEX(filename,'.',-1)) IN ('png','jpeg','jpg','webp','gif','bmp','svg','avif') THEN \
            'image'
 WHEN LOWER(SUBSTRING_INDEX(filename,'.',-1)) IN ('txt','csv','log','json','yaml','yml','md','tsv','xml','html',\
            'sql','js','py') THEN 'text'
 WHEN LOWER(SUBSTRING_INDEX(filename,'.',-1)) IN ('pdf','doc','docx','xls','xlsx','ppt','pptx','odt') THEN \
            'document'
 WHEN LOWER(SUBSTRING_INDEX(filename,'.',-1)) IN ('zip','rar','gz','7z','tar') THEN 'archive'
 ELSE 'other' END AS category
 FROM catalog c LEFT JOIN veriq_accounts u ON u.id=c.created_by LEFT JOIN veriq_account_profiles p ON \
            p.account_id=u.id AND p.deleted=0
 ), matches AS (
 SELECT * FROM entries WHERE LOCATE(LOWER(?),LOWER(filename))>0 AND LOCATE(LOWER(?),LOWER(uploader))>0
 AND (?='' OR FIND_IN_SET(origin,?)) AND (?='' OR FIND_IN_SET(category,?)) AND (?=0 OR ref_count=0)
 )");
    let count = format!("{stmt} SELECT COUNT(*) FROM matches");
    let select=format!("{stmt} SELECT JSON_OBJECT('id',file_uuid,'name',filename,'type',category,'sizeBytes',size_bytes,
 'source',origin,'createdAt',DATE_FORMAT(created_at,'%Y-%m-%dT%H:%i:%s.%fZ'),'uploader',uploader,'version',version_no,
 'parentId',parent_id,'parentName',parent_name,'turnId',turn_id,'references',ref_count)
 FROM matches ORDER BY {order} LIMIT ? OFFSET ?");
    macro_rules! scoped {
        ($sql:expr,$t:ty) => {
            query_scalar::<_, $t>($sql)
                .bind(a.w)
                .bind(inputs)
                .bind(business)
                .bind(business)
                .bind(a.uid)
                .bind(business)
                .bind(&f.q)
                .bind(&f.uploader)
                .bind(&f.source)
                .bind(&f.source)
                .bind(&f.file_type)
                .bind(&f.file_type)
                .bind(f.unused)
        };
    }
    let total = scoped!(&count, i64).fetch_one(&mut *db).await?;
    let items = scoped!(&select, Value)
        .bind(size)
        .bind((page - 1) * size)
        .fetch_all(db)
        .await?;
    Ok(response(collection::envelope(items, page, size, total)))
}

async fn details(db: &mut Db, a: &Access, id: Uuid, raw: &str, history: bool) -> Result<Response> {
    let f: Page = serde_urlencoded::from_str(raw).map_err(|_| INVALID)?;
    let (page, size) = collection::pagination(f.page, f.size.or(Some(25)), "")?;
    let root:i64=query_scalar("SELECT v.root_id FROM veriq_file_versions v JOIN veriq_step_files f ON \
            f.workspace_id=v.workspace_id AND f.id=v.file_id WHERE v.workspace_id=? AND f.public_id=? AND \
            v.deleted=0 AND f.deleted=0")
 .bind(a.w).bind(id.to_string()).fetch_optional(&mut *db).await?.ok_or(MISSING)?;
    let (source, columns, order) = if history {
        (
            "versions v LEFT JOIN veriq_accounts u ON u.id=v.created_by LEFT JOIN veriq_account_profiles p ON \
                    p.account_id=u.id AND p.deleted=0",
            "'name',v.filename,'sizeBytes',v.size_bytes,'source',v.origin,'createdAt',DATE_FORMAT(v.created_at,\
                    '%Y-%m-%dT%H:%i:%s.%fZ'),'uploader',COALESCE(p.display_name,u.email,''),'references',\
                    (SELECT COUNT(*) FROM file_refs b WHERE b.public_id=v.public_id)",
            "v.version_no DESC",
        )
    } else {
        (
            "file_refs v",
            "'kind',v.target_kind,'targetId',v.target_id,'name',v.target_name,'revision',v.target_revision",
            "v.version_no DESC,v.target_kind,v.target_id,v.target_revision DESC",
        )
    };
    let total = query_scalar(&format!(
        "{REFS} SELECT COUNT(*) FROM {source} WHERE v.root_id=?"
    ))
    .bind(a.w)
    .bind(root)
    .fetch_one(&mut *db)
    .await?;
    let items = query_scalar(&format!(
        "{REFS} SELECT JSON_OBJECT('id',v.public_id,'version',v.version_no,\
            {columns}) FROM {source} WHERE v.root_id=? ORDER BY {order} LIMIT ? OFFSET ?"
    ))
    .bind(a.w)
    .bind(root)
    .bind(size)
    .bind((page - 1) * size)
    .fetch_all(db)
    .await?;
    Ok(response(collection::envelope(items, page, size, total)))
}

// Writers serialize on the first immutable file. A stale selection cannot
// append to or retire a history the caller has not seen.
pub(super) async fn lock_head(db: &mut Db, a: &Access, id: Uuid) -> Result<(i64, i64, String)> {
    let root:i64=query_scalar("SELECT v.root_id FROM veriq_file_versions v JOIN veriq_step_files f ON \
            f.workspace_id=v.workspace_id AND f.id=v.file_id WHERE v.workspace_id=? AND f.public_id=? AND \
            v.deleted=0 AND f.deleted=0")
 .bind(a.w).bind(id.to_string()).fetch_optional(&mut *db).await?.ok_or(MISSING)?;
    query("SELECT id FROM veriq_step_files WHERE workspace_id=? AND id=? AND deleted=0 FOR UPDATE")
        .bind(a.w)
        .bind(root)
        .fetch_optional(&mut *db)
        .await?
        .ok_or(CONFLICT)?;
    let (head,n,origin):(String,i64,String)=sqlx::query_as("SELECT f.public_id,v.version_no,v.origin FROM \
            veriq_file_versions v JOIN veriq_step_files f ON f.workspace_id=v.workspace_id AND f.id=v.file_id \
            WHERE v.workspace_id=? AND v.root_id=? AND v.deleted=0 ORDER BY v.version_no DESC LIMIT 1 FOR UPDATE")
 .bind(a.w).bind(root).fetch_one(db).await?;
    checked(head == id.to_string(), Fault(409, "REVISION_CONFLICT"))?;
    Ok((root, n, origin))
}

async fn retire(db: &mut Db, a: &Access, r: &Request<'_>, id: Uuid) -> Result<Response> {
    checked(a.workspace && a.edit && !a.archived, FORBIDDEN)?;
    checked(r.query.is_empty() && r.body.is_empty(), INVALID)?;
    let (root, _, _) = lock_head(db, a, id).await?;
    // Draft saves and execution bindings take shared locks on their exact file
    // versions. Wait for those transactions before rechecking all references.
    query(
        "SELECT f.id FROM veriq_step_files f JOIN veriq_file_versions v ON v.file_id=f.id AND \
            v.workspace_id=f.workspace_id WHERE v.workspace_id=? AND v.root_id=? FOR UPDATE",
    )
    .bind(a.w)
    .bind(root)
    .fetch_all(&mut *db)
    .await?;
    let n: i64 = query_scalar(&format!(
        "{REFS} SELECT COUNT(*) FROM file_refs WHERE root_id=?"
    ))
    .bind(a.w)
    .bind(root)
    .fetch_one(&mut *db)
    .await?;
    checked(n == 0, Fault(409, "FILE_IN_USE"))?;
    query("DELETE c FROM veriq_step_file_chunks c JOIN veriq_file_versions v ON v.file_id=c.file_id AND \
            v.workspace_id=c.workspace_id WHERE v.workspace_id=? AND v.root_id=?")
 .bind(a.w).bind(root).execute(&mut *db).await?;
    query("UPDATE veriq_step_files f JOIN veriq_file_versions v ON v.file_id=f.id AND \
            v.workspace_id=f.workspace_id SET f.deleted=1,v.deleted=1,f.updated_by=?,v.updated_by=? WHERE \
            v.workspace_id=? AND v.root_id=?")
 .bind(a.uid).bind(a.uid).bind(a.w).bind(root).execute(&mut *db).await?;
    audit(
        db,
        a.w,
        &a.uid.to_string(),
        "attachment.retire",
        &id.to_string(),
        r.rid,
    )
    .await?;
    Ok(response(json!({"retired":true})))
}

async fn download(db: &mut Db, a: &Access, r: &Request<'_>, id: Uuid) -> Result<Response> {
    checked(a.download, FORBIDDEN)?;
    checked(r.query.is_empty(), INVALID)?;
    let file = metadata(db, a.w, id).await?;
    let size = file["sizeBytes"].as_u64().ok_or(CONFLICT)? as usize;
    let parts:Vec<Vec<u8>>=query_scalar("SELECT c.sealed FROM veriq_step_file_chunks c JOIN veriq_step_files f \
            ON f.workspace_id=c.workspace_id AND f.id=c.file_id WHERE f.workspace_id=? AND f.public_id=? AND \
            c.deleted=0 ORDER BY c.part LIMIT 28")
 .bind(a.w).bind(id.to_string()).fetch_all(&mut *db).await?;
    checked(parts.len() == size.div_ceil(PART), CONFLICT)?;
    let mut bytes = Vec::with_capacity(size);
    for (i, part) in parts.iter().enumerate() {
        bytes.extend_from_slice(&veriq_assets::open_upload_chunk(
            a.w,
            &step_files::scope(id, i),
            part,
        )?);
    }
    checked(
        bytes.len() == size && file["sha256"] == hex::encode(digest(&bytes)),
        CONFLICT,
    )?;
    audit(
        db,
        a.w,
        &a.uid.to_string(),
        "attachment.download",
        &id.to_string(),
        r.rid,
    )
    .await?;
    attachment_response(bytes).await
}

pub(super) async fn handle(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    tail: &[&str],
) -> Result<Response> {
    if r.method == "GET" && tail.is_empty() {
        return list(db, a, r.query).await;
    }
    checked(a.edit || a.execute, FORBIDDEN)?;
    match (r.method, tail) {
        ("GET", [id, "versions"]) => details(db, a, uuid(id)?, r.query, true).await,
        ("GET", [id, "references"]) => details(db, a, uuid(id)?, r.query, false).await,
        ("GET", [id, "content"]) => download(db, a, r, uuid(id)?).await,
        ("DELETE", [id]) => retire(db, a, r, uuid(id)?).await,
        _ => Err(MISSING),
    }
}
