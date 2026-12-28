use super::*;
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
struct Directory {
    page: Option<i64>,
    size: Option<i64>,
    q: String,
    sort: String,
    kind: Option<String>,
    kinds: Option<String>,
    exclude_kind: Option<String>,
    key: Option<String>,
    status: Option<String>,
    exclude_status: Option<String>,
    dataset_formats: Option<String>,
    assertion_types: Option<String>,
    severities: Option<String>,
}

const DATASET_FORMATS: &[&str] = &["STATIC_TABLE", "STATIC_TREE", "HTTP_TABLE", "HTTP_TREE"];
const ASSERTION_TYPES: &[&str] = &[
    "ui",
    "url",
    "request",
    "httpStatus",
    "requestField",
    "responseField",
    "responseSchema",
    "eventually",
    "duration",
    "requestCount",
    "template",
];
const SEVERITIES: &[&str] = &["BLOCK", "CONTINUE_FAIL", "WARN"];

fn selection_filter(input: Option<&str>, allowed: &[&str]) -> Result<Option<String>> {
    let Some(input) = input else { return Ok(None) };
    let mut values = Vec::new();
    for value in input.split(',') {
        checked(
            allowed.contains(&value) && !values.contains(&value),
            INVALID,
        )?;
        values.push(value);
    }
    Ok(Some(json!(values).to_string()))
}

impl Directory {
    fn terms(&self, dependents: bool) -> Result<(i64, i64, String)> {
        let n = self.page.unwrap_or(1);
        let size = self.size.unwrap_or(25);
        checked(
            (1..=1_000_000).contains(&n)
                && (1..=100).contains(&size)
                && self.q.chars().count() <= 254
                && self.key.as_deref().is_none_or(valid_key)
                && self.kind.as_deref().is_none_or(|k| KINDS.contains(&k))
                && (self.kinds.is_none()
                    || (dependents && self.kind.is_none() && self.exclude_kind.is_none()))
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
                    "kind" if dependents => "kind",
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
    project(db, a, wid, filter, None, None).await
}
pub(super) async fn detail(db: &mut Db, a: &Access, wid: &str, rid: &str) -> Result<Response> {
    project(db, a, wid, Directory::default(), Some(rid), None).await
}
pub(super) async fn dependents(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    wid: &str,
    rid: &str,
) -> Result<Response> {
    let pk: i64 = query_scalar(
        "SELECT id FROM veriq_authoring_resources WHERE workspace_id=? AND public_id=? AND deleted=0",
    )
    .bind(a.w)
    .bind(rid)
    .fetch_one(&mut *db)
    .await?;
    let filter = serde_urlencoded::from_str::<Directory>(r.query).map_err(|_| INVALID)?;
    project(db, a, wid, filter, None, Some(pk)).await
}
async fn project(
    db: &mut Db,
    a: &Access,
    wid: &str,
    f: Directory,
    rid: Option<&str>,
    dependency: Option<i64>,
) -> Result<Response> {
    let (n, size, order) = f.terms(dependency.is_some())?;
    if f.assertion_types.is_some() || f.severities.is_some() {
        checked(
            f.kind.as_deref() == Some("ASSERTION") && dependency.is_none(),
            INVALID,
        )?;
    }
    if f.dataset_formats.is_some() {
        checked(
            f.kind.as_deref() == Some("DATASET") && dependency.is_none(),
            INVALID,
        )?;
    }
    let formats = selection_filter(f.dataset_formats.as_deref(), DATASET_FORMATS)?;
    let types = selection_filter(f.assertion_types.as_deref(), ASSERTION_TYPES)?;
    let severities = selection_filter(f.severities.as_deref(), SEVERITIES)?;
    // A reference may originate in any selected kind. Resolve the union inside
    // the authorized candidates so the page and total share the same predicate.
    let kinds = selection_filter(f.kinds.as_deref(), &KINDS)?;
    // Each selection matches the current draft independently, before counting and paging.
    // No full draft bodies or credentials are returned by the directory.
    let rows=query(&format!("WITH refs AS (
        SELECT DISTINCT source.resource_id AS consumer,target.resource_id AS target
        FROM veriq_resource_dependencies e JOIN veriq_resource_versions source ON source.id=e.version_id AND \
            source.workspace_id=e.workspace_id
        JOIN veriq_resource_versions target ON target.id=e.dependency_id AND target.workspace_id=e.workspace_id
        WHERE e.workspace_id=? AND e.deleted=0 AND source.deleted=0 AND target.deleted=0),
        candidates AS (
        SELECT r.id,r.public_id,r.resource_key,r.kind,r.name,r.created_at,
        IF(r.archived=1,'ARCHIVED',IF(p.id IS NULL,'DRAFT','PUBLISHED')) AS state,d.created_at AS draft_at,d.id \
            AS draft_id,d.revision AS draft_revision,
        CASE WHEN r.kind='DATASET' THEN CONCAT(COALESCE(d.content->>'$.document.source.kind','STATIC'),'_',
            COALESCE(d.content->>'$.document.shape','TABLE')) END AS dataset_format,
        p.version_no AS published_version,p.public_id AS latest_id,p.created_at AS published_at,q.draft_id AS \
            published_draft
        FROM veriq_authoring_resources r JOIN veriq_authoring_drafts d ON d.workspace_id=r.workspace_id AND \
            d.resource_id=r.id
        AND d.revision=(SELECT MAX(v.revision) FROM veriq_authoring_drafts v WHERE \
            v.workspace_id=r.workspace_id AND v.resource_id=r.id AND v.deleted=0)
        LEFT JOIN veriq_resource_versions p ON p.workspace_id=r.workspace_id AND p.resource_id=r.id
        AND p.version_no=(SELECT MAX(z.version_no) FROM veriq_resource_versions z WHERE z.resource_id=r.id AND \
            z.workspace_id=r.workspace_id AND z.deleted=0)
        LEFT JOIN veriq_draft_validations q ON q.workspace_id=r.workspace_id AND q.id=p.validation_id
        WHERE r.workspace_id=? AND r.deleted=0 AND (? IS NULL OR EXISTS(SELECT 1 FROM refs WHERE consumer=r.id \
            AND target=?))
        AND (? IS NULL OR r.public_id=?) AND (? IS NULL OR r.kind=?)
        AND (? IS NULL OR JSON_CONTAINS(CAST(? AS JSON),JSON_QUOTE(r.kind)))
        AND (? IS NULL OR FIND_IN_SET(r.kind,?)=0) AND (? IS NULL OR UPPER(r.resource_key)=?)
        AND (? IS NULL OR JSON_OVERLAPS(d.content->'$.document.assertions[*].type',CAST(? AS JSON)))
        AND (? IS NULL OR JSON_OVERLAPS(d.content->'$.document.assertions[*].severity',CAST(? AS JSON)))
        AND LOCATE(LOWER(?),LOWER(CONCAT_WS(' ',r.resource_key,r.name)))>0),
        matches AS (SELECT * FROM candidates WHERE (? IS NULL OR state=?) AND (? IS NULL OR state<>?)
            AND (? IS NULL OR JSON_CONTAINS(CAST(? AS JSON),JSON_QUOTE(dataset_format)))),
        chosen AS (SELECT *,ROW_NUMBER() OVER(ORDER BY {order}) AS pos FROM matches ORDER BY {order} LIMIT ? \
            OFFSET ?)
        SELECT totals.n,h.*,(SELECT COUNT(*) FROM refs WHERE target=h.id) AS uses_count,
        CAST(JSON_LENGTH(frozen.content,'$.document.steps') AS SIGNED) AS published_steps,\
            CAST(JSON_LENGTH(frozen.content,'$.document.cases') AS SIGNED) AS published_cases,u.public_id AS \
            editor,COALESCE(p.display_name,u.email) AS editor_name,
        CASE h.kind
        WHEN 'DATASET' THEN JSON_OBJECT(
            'format',h.dataset_format,
            'fieldCount',COALESCE(JSON_LENGTH(d.content,'$.document.fields'),JSON_LENGTH(d.content,\
            '$.document.columns')),
            'entryCount',COALESCE(JSON_LENGTH(d.content,'$.document.source.rows'),JSON_LENGTH(d.content,\
            '$.document.rows')))
        WHEN 'ASSERTION' THEN JSON_OBJECT(
            'assertionCount',JSON_LENGTH(d.content,'$.document.assertions'),
            'parameterCount',COALESCE(JSON_LENGTH(d.content,'$.document.parameters'),0),
            'assertionTypes',d.content->'$.document.assertions[*].type',
            'severities',d.content->'$.document.assertions[*].severity')
        WHEN 'FIXTURE' THEN JSON_OBJECT(
            'ttlSeconds',d.content->'$.document.ttlSeconds',
            'inputParameterCount',IF(JSON_TYPE(d.content->'$.document.inputSchema.properties')='OBJECT',
                JSON_LENGTH(d.content,'$.document.inputSchema.properties'),0),
            'outputParameterCount',IF(JSON_TYPE(d.content->'$.document.outputSchema.properties')='OBJECT',
                JSON_LENGTH(d.content,'$.document.outputSchema.properties'),0))
        ELSE JSON_OBJECT('steps',JSON_LENGTH(d.content,'$.document.steps'),'cases',JSON_LENGTH(d.content,\
            '$.document.cases'),
            'elements',JSON_LENGTH(d.content,'$.document.elements')) END AS summary
        FROM (SELECT COUNT(*) AS n FROM matches) totals LEFT JOIN chosen h ON TRUE
        LEFT JOIN veriq_authoring_drafts frozen ON frozen.id=h.published_draft LEFT JOIN veriq_authoring_drafts \
            d ON d.id=h.draft_id LEFT JOIN veriq_accounts u ON u.id=d.created_by
        LEFT JOIN veriq_account_profiles p ON p.account_id=u.id AND p.deleted=0 ORDER BY h.pos"))
        .bind(a
            .w)
        .bind(a
            .w)
        .bind(dependency)
        .bind(dependency)
        .bind(rid)
        .bind(rid)
        .bind(&f
            .kind)
        .bind(&f
            .kind)
        .bind(&kinds)
        .bind(&kinds)
        .bind(&f
            .exclude_kind)
        .bind(&f
            .exclude_kind)
        .bind(&f
            .key)
        .bind(&f
            .key)
        .bind(&types).bind(&types).bind(&severities).bind(&severities)
        .bind(f.q.trim()).bind(&f.status).bind(&f.status).bind(&f.exclude_status).bind(&f.exclude_status)
        .bind(&formats).bind(&formats).bind(size).bind((n-1)*size).fetch_all(db).await?;
    let total: i64 = rows.first().ok_or(BUSY)?.try_get("n")?;
    let mut items = Vec::new();
    for row in rows {
        let Some(public) = row.try_get::<Option<String>, _>("public_id")? else {
            continue;
        };
        let kind: String = row.try_get("kind")?;
        let mut item = json!({
            "id": public,
            "workspaceId": wid,
            "kind": kind,
            "key": row.try_get::<String,_>("resource_key")?.to_ascii_uppercase(),
            "name":row.try_get::<String,_>("name")?,"status":row.try_get::<String,_>("state")?});
        let time = timestamp(row.try_get("draft_at")?);
        let data: Value = row.try_get("summary")?;
        let modified = match row.try_get::<Option<i64>, _>("published_draft")? {
            Some(id) => id != row.try_get::<i64, _>("draft_id")?,
            None => row.try_get::<i64, _>("draft_revision")? > 1,
        };
        match kind.as_str() {
            "CASE" => {
                item["caseSummary"] = json!({
                    "draftStepCount": data["steps"],
                    "draftUpdatedAt": time,
                    "hasUnpublishedChanges": modified
                })
            }
            "SUITE" => {
                item["suiteSummary"] = json!({
                    "draftCaseCount": data["cases"],
                    "draftUpdatedAt": time,
                    "hasUnpublishedChanges": modified
                })
            }
            "ELEMENT_CATALOG" | "FIXTURE" | "ASSERTION" | "DATASET" => {
                let mut summary = if kind == "ELEMENT_CATALOG" {
                    json!({"elementCount":data["elements"]})
                } else {
                    let mut draft = data;
                    if kind == "DATASET"
                        && matches!(draft["format"].as_str(), Some("HTTP_TABLE" | "HTTP_TREE"))
                    {
                        draft.as_object_mut().ok_or(BUSY)?.remove("entryCount");
                    }
                    if kind == "ASSERTION" {
                        for field in ["assertionTypes", "severities"] {
                            let values = draft[field].as_array_mut().ok_or(BUSY)?;
                            let mut seen = std::collections::HashSet::new();
                            values.retain(|value| seen.insert(value.clone()));
                            if field == "severities" {
                                values.sort_by_key(|value| {
                                    SEVERITIES.iter().position(|level| value == level)
                                });
                            }
                        }
                    }
                    draft["hasUnpublishedChanges"] = json!(modified);
                    if let Some(version) = row.try_get::<Option<i64>, _>("published_version")? {
                        draft["latestVersionNo"] = json!(version);
                    }
                    draft
                };
                summary["referenceCount"] = json!(row.try_get::<i64, _>("uses_count")?);
                summary["lastSavedAt"] = json!(time);
                summary["lastModifiedBy"] = json!({
                    "id": row.try_get::<String, _>("editor")?,
                    "displayName": row.try_get::<String, _>("editor_name")?
                });
                let key = match kind.as_str() {
                    "DATASET" => "datasetSummary",
                    "FIXTURE" => "fixtureSummary",
                    "ASSERTION" => "assertionSummary",
                    _ => "catalogSummary",
                };
                item[key] = summary;
            }
            _ => {}
        }
        if let Some(id) = row.try_get::<Option<String>, _>("latest_id")? {
            item["latestVersionId"] = json!(id);
            if matches!(kind.as_str(), "SUITE" | "CASE") {
                let (target, field, key) = if kind == "CASE" {
                    ("caseSummary", "stepCount", "published_steps")
                } else {
                    ("suiteSummary", "caseCount", "published_cases")
                };
                let mut v = json!({
                    "versionNo": row.try_get::<i64,_>("published_version")?,
                    "publishedAt": timestamp(row.try_get("published_at")?)
                });
                v[field] = json!(row.try_get::<i64, _>(key)?);
                item[target]["latestPublishedVersion"] = v;
            }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn directory_paging_defaults_and_explicit_limits() {
        for dependents in [false, true] {
            let paging = |query: &str| {
                let input: Directory = serde_urlencoded::from_str(query).map_err(|_| INVALID)?;
                input.terms(dependents).map(|(page, size, _)| (page, size))
            };
            assert_eq!(paging("").unwrap(), (1, 25));
            assert_eq!(paging("page=2").unwrap(), (2, 25));
            assert_eq!(paging("size=10").unwrap(), (1, 10));
            assert_eq!(paging("page=3&size=100").unwrap(), (3, 100));
            for unit in ["x", "页", "😀"] {
                assert!(paging(&format!("q={}", unit.repeat(254))).is_ok());
                assert!(paging(&format!("q={}", unit.repeat(255))).is_err());
            }
            for query in [
                "page=0",
                "page=1000001",
                "page=1&page=2",
                "size=0",
                "size=101",
                "size=",
                "size=10&size=25",
            ] {
                assert!(paging(query).is_err(), "{query}");
            }
        }
    }

    #[test]
    fn only_references_accept_kind_order_and_multiple_kinds() {
        let filter = |s| serde_urlencoded::from_str::<Directory>(s).unwrap();
        for query in ["sort=kind:asc", "kinds=CASE,FLOW"] {
            let input = filter(query);
            assert!(input.terms(false).is_err());
            assert!(input.terms(true).is_ok());
        }
        let order = filter("sort=kind:desc,status:asc").terms(true).unwrap().2;
        assert_eq!(order, "kind DESC,state ASC,created_at DESC,id DESC");
        for query in [
            "sort=kind:desc,kind:asc",
            "sort=kind:other",
            "kinds=CASE&kind=CASE",
            "kinds=CASE&excludeKind=CASE",
        ] {
            assert!(filter(query).terms(true).is_err());
        }
        for kinds in ["", "CASE,CASE", "CASE,", "case", "UNKNOWN"] {
            assert!(selection_filter(Some(kinds), &KINDS).is_err());
        }
    }
}
