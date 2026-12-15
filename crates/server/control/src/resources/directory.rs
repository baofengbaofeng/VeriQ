use super::*;
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
struct Directory {
    page: Option<i64>,
    size: Option<i64>,
    q: String,
    sort: String,
    kind: Option<String>,
    exclude_kind: Option<String>,
    key: Option<String>,
    status: Option<String>,
    exclude_status: Option<String>,
}
impl Directory {
    fn terms(&self) -> Result<(i64, i64, String)> {
        let n = self.page.unwrap_or(1);
        let size = self.size.unwrap_or(10);
        checked(
            (1..=1_000_000).contains(&n)
                && (1..=100).contains(&size)
                && self.q.len() <= 512
                && self.key.as_deref().is_none_or(valid_key)
                && self.kind.as_deref().is_none_or(|k| KINDS.contains(&k))
                && self
                    .exclude_kind
                    .as_deref()
                    .is_none_or(|s| s.split(',').all(|k| KINDS.contains(&k)))
                && [&self.status, &self.exclude_status]
                    .into_iter()
                    .flatten()
                    .all(|s| matches!(s.as_str(), "DRAFT" | "PUBLISHED" | "ARCHIVED")),
            INVALID,
        )?;
        let mut order = vec![];
        let mut seen = std::collections::HashSet::new();
        if !self.sort.is_empty() {
            for term in self.sort.split(',') {
                let (key, dir) = term.split_once(':').ok_or(INVALID)?;
                checked(seen.insert(key), INVALID)?;
                let field = match key {
                    "createdAt" => "created_at",
                    "updatedAt" => "draft_at",
                    "status" => "state",
                    "version" => "published_version",
                    _ => return Err(INVALID),
                };
                let direction = match dir {
                    "desc" => "DESC",
                    "asc" => "ASC",
                    _ => return Err(INVALID),
                };
                order.push(format!("{field} {direction}"));
            }
        }
        if !seen.contains("createdAt") {
            order.push("created_at DESC".into());
        }
        order.push("id DESC".into());
        Ok((n, size, order.join(",")))
    }
}

pub(super) async fn list(db: &mut Db, r: &Request<'_>, a: &Access, wid: &str) -> Result<Response> {
    let filter = serde_urlencoded::from_str::<Directory>(r.query).map_err(|_| INVALID)?;
    project(db, a, wid, filter, None).await
}
pub(super) async fn detail(db: &mut Db, a: &Access, wid: &str, rid: &str) -> Result<Response> {
    project(db, a, wid, Directory::default(), Some(rid)).await
}
async fn project(
    db: &mut Db,
    a: &Access,
    wid: &str,
    f: Directory,
    rid: Option<&str>,
) -> Result<Response> {
    let (n, size, order) = f.terms()?;
    // Window lightweight headers before reading counters from any typed JSON.
    // No full draft bodies or credentials are returned by the directory.
    let rows=query(&format!("WITH candidates AS (
        SELECT r.id,r.public_id,r.resource_key,r.kind,r.name,r.created_at,
        IF(r.archived=1,'ARCHIVED','DRAFT') AS state,d.created_at AS draft_at,d.id AS draft_id,NULL AS published_version
        FROM authoring_resources r JOIN authoring_drafts d ON d.workspace_id=r.workspace_id AND d.resource_id=r.id
        AND d.revision=(SELECT MAX(v.revision) FROM authoring_drafts v WHERE v.workspace_id=r.workspace_id AND v.resource_id=r.id AND v.deleted=0)
        WHERE r.workspace_id=? AND r.deleted=0 AND (? IS NULL OR r.public_id=?) AND (? IS NULL OR r.kind=?)
        AND (? IS NULL OR FIND_IN_SET(r.kind,?)=0) AND (? IS NULL OR r.resource_key=?)
        AND LOCATE(LOWER(?),LOWER(CONCAT_WS(' ',r.resource_key,r.name)))>0),
        matches AS (SELECT * FROM candidates WHERE (? IS NULL OR state=?) AND (? IS NULL OR state<>?)),
        chosen AS (SELECT *,ROW_NUMBER() OVER(ORDER BY {order}) AS pos FROM matches ORDER BY {order} LIMIT ? OFFSET ?)
        SELECT totals.n,h.*,u.public_id AS editor,COALESCE(p.display_name,u.email) AS editor_name,
        JSON_OBJECT('steps',JSON_LENGTH(d.content,'$.document.steps'),'cases',JSON_LENGTH(d.content,'$.document.cases'),
            'elements',JSON_LENGTH(d.content,'$.document.elements'),'fields',COALESCE(JSON_LENGTH(d.content,'$.document.fields'),JSON_LENGTH(d.content,'$.document.columns')),
            'source',d.content->'$.document.source.kind','shape',d.content->'$.document.shape',
            'entries',COALESCE(JSON_LENGTH(d.content,'$.document.source.rows'),JSON_LENGTH(d.content,'$.document.rows'))) AS summary
        FROM (SELECT COUNT(*) AS n FROM matches) totals LEFT JOIN chosen h ON TRUE
        LEFT JOIN authoring_drafts d ON d.id=h.draft_id LEFT JOIN accounts u ON u.id=d.created_by
        LEFT JOIN account_profiles p ON p.account_id=u.id AND p.deleted=0 ORDER BY h.pos"))
        .bind(a.w).bind(rid).bind(rid).bind(&f.kind).bind(&f.kind).bind(&f.exclude_kind).bind(&f.exclude_kind).bind(&f.key).bind(&f.key)
        .bind(f.q.trim()).bind(&f.status).bind(&f.status).bind(&f.exclude_status).bind(&f.exclude_status)
        .bind(size).bind((n-1)*size).fetch_all(db).await?;
    let total: i64 = rows.first().ok_or(BUSY)?.try_get("n")?;
    let mut items = Vec::new();
    for row in rows {
        let Some(public) = row.try_get::<Option<String>, _>("public_id")? else {
            continue;
        };
        let kind: String = row.try_get("kind")?;
        let mut item = json!({"id":public,"workspaceId":wid,"kind":kind,"key":row.try_get::<String,_>("resource_key")?,
            "name":row.try_get::<String,_>("name")?,"status":row.try_get::<String,_>("state")?});
        let time = timestamp(row.try_get("draft_at")?);
        let data: Value = row.try_get("summary")?;
        match kind.as_str() {
            "CASE" => {
                item["caseSummary"] = json!({"draftStepCount":data["steps"],"draftUpdatedAt":time,"hasUnpublishedChanges":true})
            }
            "SUITE" => {
                item["suiteSummary"] = json!({"draftCaseCount":data["cases"],"draftUpdatedAt":time,"hasUnpublishedChanges":true})
            }
            "ELEMENT_CATALOG" => {
                item["catalogSummary"] = json!({"elementCount":data["elements"],"referenceCount":0,
                "lastSavedAt":time,"lastModifiedBy":{"id":row.try_get::<String,_>("editor")?,"displayName":row.try_get::<String,_>("editor_name")?}})
            }
            "DATASET" => {
                let source = data["source"].as_str().unwrap_or("STATIC");
                let shape = data["shape"].as_str().unwrap_or("TABLE");
                let mut summary = json!({"format":format!("{source}_{shape}"),"fieldCount":data["fields"],"lastSavedAt":time,"hasUnpublishedChanges":true});
                if source == "STATIC" {
                    summary["entryCount"] = data["entries"].clone();
                }
                item["datasetSummary"] = summary;
            }
            _ => {}
        }
        items.push(item);
    }
    if rid.is_some() {
        return Ok(response(items.pop().ok_or(MISSING)?));
    }
    Ok(response(
        json!({"page":n,"size":size,"total":total,"totalPages":(total+size-1)/size,"items":items}),
    ))
}
