use super::*;
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Page {
    page: Option<i64>,
    size: Option<i64>,
    pub q: String,
    sort: String,
    parsed_only: Option<bool>,
    parse_statuses: String,
    submitter_ids: String,
}
impl Page {
    pub fn read(r: &Request<'_>, documents: bool) -> Result<(Self, i64, i64, String)> {
        let filter: Self = serde_urlencoded::from_str(r.query).map_err(|_| INVALID)?;
        let (page, size) = bounds(filter.page, filter.size, &filter.q)?;
        let mut seen = std::collections::HashSet::new();
        let mut order = Vec::new();
        if !documents {
            checked(
                filter.parsed_only.is_none()
                    && filter.parse_statuses.is_empty()
                    && filter.submitter_ids.is_empty(),
                INVALID,
            )?;
        }
        if !filter.sort.is_empty() {
            for item in filter.sort.split(',') {
                let (name, dir) = item.split_once(':').ok_or(INVALID)?;
                checked(seen.insert(name), INVALID)?;
                let key = match (documents, name) {
                    (_, "createdAt") => "created_at",
                    (true, "parseStatus") => "parse_status",
                    (true, "revision") | (false, "version") => "revision",
                    _ => return Err(INVALID),
                };
                let direction = match dir {
                    "asc" => "ASC",
                    "desc" => "DESC",
                    _ => return Err(INVALID),
                };
                order.push(format!("{key} {direction}"));
            }
        }
        if !seen.contains("createdAt") {
            order.push("created_at DESC".into());
        }
        order.push("id DESC".into());
        Ok((filter, page, size, order.join(",")))
    }
}
fn bounds(page: Option<i64>, size: Option<i64>, q: &str) -> Result<(i64, i64)> {
    let (page, size) = (page.unwrap_or(1), size.unwrap_or(25));
    checked(
        (1..=1_000_000).contains(&page) && (1..=100).contains(&size) && q.chars().count() <= 254,
        INVALID,
    )?;
    Ok((page, size))
}
pub(super) fn page(items: Vec<Value>, total: i64, page: i64, size: i64) -> Response {
    response(
        json!({"items":items,"total":total,"page":page,"size":size,"totalPages":(total+size-1)/size}),
    )
}

const FIELDS:&str="v.id,v.public_id,v.asset_key,v.revision,v.title,v.created_at,
    u.public_id AS actor,COALESCE(p.display_name,u.email) AS label,
    JSON_EXTRACT(v.body,'$.sources') AS sources,
    (SELECT COUNT(*) FROM veriq_case_links l WHERE l.workspace_id=v.workspace_id AND l.version_id=v.id AND \
        l.deleted=0) AS cited";
const SOURCE: &str = " FROM veriq_asset_versions v JOIN veriq_accounts u ON u.id=v.created_by
    LEFT JOIN veriq_account_profiles p ON p.account_id=u.id AND p.deleted=0
    WHERE v.workspace_id=? AND v.kind='REQUIREMENT' AND v.deleted=0";

fn project(row: &MySqlRow, download: bool, full: bool) -> Result<Value> {
    let files: Value = row.try_get("sources")?;
    let sources = files.as_array().filter(|f| !f.is_empty()).ok_or(BUSY)?;
    let first = sources[0]["name"].as_str().ok_or(BUSY)?;
    let kind = if sources.len() == 1 {
        media(first)?.0
    } else {
        "MARKDOWN"
    };
    let mut data = json!({
        "documentId": row.try_get::<String,_>("public_id")?,
        "key": row.try_get::<String,_>("asset_key")?.to_ascii_uppercase(),
        "title":row.try_get::<String,_>("title")?,"revision":row.try_get::<i64,_>("revision")?,
        "createdAt":timestamp(row.try_get("created_at")?),"parseStatus":"PARSED","attachmentCount":sources.len(),
        "linkedCaseCount": row.try_get::<i64,_>("cited")?,
        "originalAvailable": download,
        "sourceName": first,
        "sourceFormat": kind,
        "sha256": if sources.len()==1{sources[0]["sha256"].clone()}else{
            json!(hex::encode(row.try_get::<Vec<u8>,_>("digest")?))
        },
        "importedBy":{"id":row.try_get::<String,_>("actor")?,"displayName":row.try_get::<String,_>("label")?}});
    if full {
        if download {
            data["originals"] = Value::Array(
                sources
                    .iter()
                    .map(|f| json!({"name":f["name"],"attachmentId":f["id"]}))
                    .collect(),
            );
        }
        let body: Value = row.try_get("body")?;
        let preview = citations::preview(&body)?;
        data["source"] = preview.source;
        data["automaticMarkdown"] = json!(preview.markdown);
        data["editRevision"] = json!(row.try_get::<Option<i64>, _>("edited")?.unwrap_or(0));
        if let Some(edit) = row.try_get::<Option<String>, _>("markdown")? {
            data["editedMarkdown"] = json!(edit);
            data["markdown"] = json!(edit);
        } else {
            data["markdown"] = json!(preview.markdown);
        }
        data["diff"] = body["diff"].clone();
    }
    Ok(data)
}
pub(super) async fn detail(db: &mut Db, a: &Access, did: &str) -> Result<Response> {
    let row = query(&format!(
        "SELECT {FIELDS},v.digest,v.body,
        (SELECT e.revision FROM veriq_requirement_edits e WHERE e.workspace_id=v.workspace_id AND \
            e.version_id=v.id AND e.deleted=0 ORDER BY e.revision DESC LIMIT 1) AS edited,
        (SELECT e.markdown FROM veriq_requirement_edits e WHERE e.workspace_id=v.workspace_id AND \
            e.version_id=v.id AND e.deleted=0 ORDER BY e.revision DESC LIMIT 1) AS markdown
        {SOURCE} AND v.public_id=?"
    ))
    .bind(a.w)
    .bind(did)
    .fetch_one(db)
    .await?;
    let allow = a.download;
    let value = tokio::task::spawn_blocking(move || project(&row, allow, true))
        .await
        .map_err(|_| BUSY)??;
    Ok(response(value))
}

pub(super) async fn list(db: &mut Db, r: &Request<'_>, a: &Access) -> Result<Response> {
    let (f, n, size, order) = Page::read(r, true)?;
    // Only parsed revisions are persisted, so every row already satisfies parsedOnly.
    // An explicit parseStatuses filter can still exclude those rows.
    let mut show = f.parse_statuses.is_empty();
    if !show {
        let mut seen = std::collections::HashSet::new();
        for status in f.parse_statuses.split(',') {
            checked(
                matches!(status, "PARSED" | "PENDING" | "FAILED") && seen.insert(status),
                INVALID,
            )?;
            show |= status == "PARSED";
        }
    }
    if !f.submitter_ids.is_empty() {
        let mut ids = std::collections::HashSet::new();
        for user in f.submitter_ids.split(',') {
            checked(
                Uuid::parse_str(user).is_ok_and(|u| u.to_string() == user)
                    && ids.insert(user)
                    && ids.len() <= 100,
                INVALID,
            )?;
        }
    }
    if !show {
        return Ok(page(vec![], 0, n, size));
    }
    // Count and retrieve one consistent page. Avoid materializing source
    // bodies or the linked-case aggregate for rows outside this window.
    let rows=query(&format!("WITH matches AS (SELECT v.id,v.revision,v.created_at,'PARSED' AS parse_status {SOURCE}
        AND (?='' OR FIND_IN_SET(u.public_id,?)>0) AND LOCATE(LOWER(?),LOWER(CONCAT_WS(' ',v.asset_key,\
            v.title)))>0),
        selected AS (SELECT id,ROW_NUMBER() OVER (ORDER BY {order}) AS pos FROM matches ORDER BY {order} LIMIT \
            ? OFFSET ?)
        SELECT counts.n,{FIELDS},v.digest FROM (SELECT COUNT(*) AS n FROM matches) counts LEFT JOIN selected x \
            ON TRUE
        LEFT JOIN veriq_asset_versions v ON v.id=x.id LEFT JOIN veriq_accounts u ON u.id=v.created_by
        LEFT JOIN veriq_account_profiles p ON p.account_id=u.id AND p.deleted=0 ORDER BY x.pos"))
        .bind(a
            .w)
        .bind(&f
            .submitter_ids)
        .bind(&f
            .submitter_ids)
        .bind(f
            .q
            .trim())
        .bind(size)
        .bind((n-1)*size)
        .fetch_all(db).await?;
    let total = rows.first().ok_or(BUSY)?.try_get("n")?;
    let mut items = Vec::new();
    for row in rows {
        if row.try_get::<Option<i64>, _>("id")?.is_some() {
            items.push(project(&row, a.download, false)?);
        }
    }
    Ok(page(items, total, n, size))
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
struct VersionFilter {
    page: Option<i64>,
    size: Option<i64>,
    q: String,
    kind: Option<String>,
    resource_id: Option<Uuid>,
    exclude_archived: Option<bool>,
}

// Only the single-resource comparison picker presents vN as the primary label.
// Workspace-wide pickers must still find resources named e.g. "v2".
impl VersionFilter {
    fn revision(&self) -> Option<i64> {
        self.resource_id?;
        let digits = self.q.trim().strip_prefix(['v', 'V'])?;
        resources::publication::version_number(digits)
    }
}

pub(crate) async fn options(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    tail: &[&str],
) -> Result<Response> {
    let f: VersionFilter = serde_urlencoded::from_str(r.query).map_err(|_| INVALID)?;
    let (n, size) = bounds(f.page, f.size, &f.q)?;
    let (target, detail) = match tail {
        [] => (f.resource_id.map(|id| id.to_string()), false),
        [id] if r.query.is_empty() => (
            Some(Uuid::parse_str(id).map_err(|_| INVALID)?.to_string()),
            true,
        ),
        _ => return Err(INVALID),
    };
    checked(
        f.kind
            .as_deref()
            .is_none_or(|v| resources::KINDS.contains(&v)),
        INVALID,
    )?;
    let column = if detail { "public_id" } else { "resource_id" };
    let revision = f.revision();
    let rows=query(&format!("WITH available AS (
        SELECT public_id,public_id AS resource_id,title,revision,digest,resource_key,created_at,'CASE' AS kind \
            FROM veriq_publications p
        WHERE workspace_id=? AND deleted=0 AND NOT EXISTS (SELECT 1 FROM veriq_resource_versions r WHERE \
            r.workspace_id=p.workspace_id AND r.public_id=p.public_id)
        UNION ALL
        SELECT v.public_id,r.public_id,r.name,v.version_no,d.document_hash,r.resource_key,v.created_at,r.kind
        FROM veriq_resource_versions v JOIN veriq_authoring_resources r ON r.workspace_id=v.workspace_id AND \
            r.id=v.resource_id
        JOIN veriq_draft_validations q ON q.workspace_id=v.workspace_id AND q.id=v.validation_id
        JOIN veriq_authoring_drafts d ON d.workspace_id=v.workspace_id AND d.id=q.draft_id
        WHERE v.workspace_id=? AND v.deleted=0 AND r.deleted=0 AND (?=0 OR r.archived=0)),
        matches AS (SELECT * FROM available WHERE (? IS NULL OR {column}=?) AND (? IS NULL OR kind=?)
        AND IF(? IS NULL,LOCATE(LOWER(?),LOWER(CONCAT_WS(' ',title,resource_key,public_id)))>0,revision=?)),
        selected AS (SELECT * FROM matches ORDER BY created_at DESC,public_id DESC LIMIT ? OFFSET ?)
        SELECT counts.n,x.* FROM (SELECT COUNT(*) AS n FROM matches) counts LEFT JOIN selected x ON TRUE ORDER \
            BY x.created_at DESC,x.public_id DESC"))
        .bind(a
            .w)
        .bind(a
            .w)
        .bind(f
            .exclude_archived
            .unwrap_or(false))
        .bind(&target)
        .bind(&target)
        .bind(&f
            .kind)
        .bind(&f
            .kind)
        .bind(revision)
        .bind(f.q.trim())
        .bind(revision)
        .bind(size)
        .bind((n-1)*size)
        .fetch_all(&mut *db).await?;
    let total = rows.first().ok_or(BUSY)?.try_get("n")?;
    let mut items = Vec::new();
    for row in rows {
        let Some(id) = row.try_get::<Option<String>, _>("public_id")? else {
            continue;
        };
        items
            .push(json!({
            "id": id,
            "resourceId": row.try_get::<String,_>("resource_id")?,
            "kind": row.try_get::<String,_>("kind")?,
            "resourceName": row.try_get::<String,_>("title")?,
            "resourceKey": row.try_get::<Option<String>,_>("resource_key")?.unwrap_or_else(||id.clone()),
            "versionNo": row.try_get::<i64,_>("revision")?,
            "sha256": hex::encode(row.try_get::<Vec<u8>,_>("digest")?)
        }));
    }
    if detail {
        let mut option = items.pop().ok_or(MISSING)?;
        // Only the exact selection needs a document. Resolve the frozen draft
        // under the same workspace scope and leave legacy publications as metadata.
        let content: Option<Value> = sqlx::query_scalar("SELECT d.content FROM veriq_resource_versions v
            JOIN veriq_draft_validations q ON q.workspace_id=v.workspace_id AND q.id=v.validation_id
            JOIN veriq_authoring_drafts d ON d.workspace_id=v.workspace_id AND d.id=q.draft_id
            WHERE v.workspace_id=? AND v.public_id=? AND v.deleted=0 AND q.deleted=0 AND d.deleted=0")
            .bind(a.w).bind(option["id"].as_str().ok_or(MISSING)?).fetch_optional(&mut *db).await?;
        if let Some(document) = content {
            option["content"] = document;
        }
        return Ok(response(option));
    }
    Ok(page(items, total, n, size))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_labels_are_exact_and_only_apply_within_one_resource() {
        for (q, expected) in [
            (" V12 ", Some(12)),
            ("v2", Some(2)),
            ("2", None),
            ("v+2", None),
            ("v0", None),
        ] {
            let mut options = VersionFilter {
                q: q.into(),
                ..Default::default()
            };
            assert_eq!(options.revision(), None);
            options.resource_id = Some(Uuid::nil());
            assert_eq!(options.revision(), expected);
        }
    }

    #[test]
    fn directory_paging_defaults_and_explicit_limits() {
        assert_eq!(bounds(None, None, "").unwrap(), (1, 25));
        assert_eq!(bounds(Some(2), None, "test").unwrap(), (2, 25));
        assert_eq!(bounds(None, Some(10), "").unwrap(), (1, 10));
        assert_eq!(bounds(Some(3), Some(100), "").unwrap(), (3, 100));
        for unit in ["x", "页", "😀"] {
            assert!(bounds(None, None, &unit.repeat(254)).is_ok());
            assert!(bounds(None, None, &unit.repeat(255)).is_err());
        }
        for (page, size) in [(0, 10), (1_000_001, 10), (1, 0), (1, 101)] {
            assert!(bounds(Some(page), Some(size), "").is_err());
        }
        for query in ["size=", "size=10&size=25", "page=1&page=2"] {
            assert!(serde_urlencoded::from_str::<Page>(query).is_err());
            assert!(serde_urlencoded::from_str::<VersionFilter>(query).is_err());
        }
    }
}
