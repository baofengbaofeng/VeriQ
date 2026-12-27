use super::*;
use std::collections::{BTreeMap, BTreeSet};

pub(super) struct Preview {
    pub source: Value,
    pub markdown: String,
    locations: BTreeMap<String, Value>,
    ambiguous: BTreeSet<String>,
}

// A line displayed to the user always resolves to the same immutable anchor.
// Retain gaps in single text files and distinguish the same line in two files.
pub(super) fn preview(body: &Value) -> Result<Preview> {
    let mut locations = BTreeMap::new();
    let mut lines = vec![];
    let mut sheets: BTreeMap<String, Vec<Value>> = BTreeMap::new();
    let mut content = String::new();
    let files = body["sources"].as_array().ok_or(BUSY)?;
    let anchors = body["anchors"].as_object().ok_or(BUSY)?;
    let mut groups = vec![];
    let mut candidates = BTreeMap::<&str, Vec<(&str, &str)>>::new();
    let mut ordinal = 0;
    for f in files {
        let name = f["name"].as_str().ok_or(BUSY)?;
        let kind = media(name)?.0;
        let prefix = format!("{name}#");
        let mut rows = anchors
            .iter()
            .filter_map(|(key, text)| key.strip_prefix(&prefix).map(|loc| (key, loc, text)))
            .collect::<Vec<_>>();
        // SQL JSON and serde feature sets can return keys in different orders.
        // Break numeric ties with the original lexical anchor order.
        rows.sort_by_cached_key(|(key, s, _)| {
            let numbers = s
                .split(|c: char| !c.is_ascii_digit())
                .filter_map(|n| n.parse::<u32>().ok())
                .collect::<Vec<_>>();
            (numbers, *key)
        });
        // Preserve the last number assigned by the original prefix scan,
        // including the gaps from duplicate candidates in earlier files.
        if files.len() > 1 {
            for &(key, loc, _) in &rows {
                ordinal += 1;
                locations.insert(key.clone(), json!({"line":ordinal}));
                candidates.entry(key).or_default().push((name, loc));
            }
        }
        groups.push((name, kind, rows));
    }
    let mut ambiguous = BTreeSet::new();
    let mut owners = BTreeMap::new();
    for (key, possible) in candidates {
        if possible.len() > 1 {
            let mut matches = possible
                .iter()
                .filter(|(name, loc)| veriq_assets::matches_location(name, loc));
            let first = matches.next();
            if first.is_none() || matches.next().is_some() {
                ambiguous.insert(key.to_owned());
            }
            owners.insert(key, first.unwrap_or(&possible[0]).0);
        }
    }
    for (name, kind, rows) in groups {
        if files.len() > 1 {
            content.push_str(&format!("\n\n## {name}\n\n"));
        }
        let mut previous = 0;
        for (key, loc, text) in rows {
            if owners.get(key.as_str()).is_some_and(|owner| *owner != name) {
                continue;
            }
            let text = text.as_str().ok_or(BUSY)?;
            let warning = if ambiguous.contains(key) {
                "[Ambiguous location] "
            } else {
                ""
            };
            let position = if kind == "XLSX" && files.len() == 1 {
                let (sheet, cell) = loc.rsplit_once('!').ok_or(BUSY)?;
                sheets
                    .entry(sheet.to_owned())
                    .or_default()
                    .push(json!({(cell):text}));
                content.push_str(&format!("{loc}  "));
                json!({"sheet":sheet,"cell":cell})
            } else {
                let n = if files.len() == 1 && kind == "MARKDOWN" {
                    loc.strip_prefix("line:")
                        .and_then(|s| s.parse::<usize>().ok())
                        .ok_or(BUSY)?
                } else if files.len() > 1 {
                    locations[key]["line"].as_u64().ok_or(BUSY)? as usize
                } else {
                    lines.len() + 1
                };
                if files.len() == 1 && n > previous + 1 && kind == "MARKDOWN" {
                    content.push('\n');
                }
                previous = n;
                let label = if files.len() == 1 {
                    text.to_owned()
                } else {
                    format!("{warning}{name} {loc}  {text}")
                };
                lines.push(json!({"line":n,"text":label}));
                json!({"line":n})
            };
            locations.insert(key.clone(), position);
            content.push_str(warning);
            content.push_str(text);
            content.push('\n');
        }
    }
    let source = if sheets.is_empty() {
        json!({"lines":lines})
    } else {
        json!({
            "worksheets": sheets.into_iter().map(|(sheet,rows)|json!({"sheet":sheet,"rows":rows})).collect::<Vec<_>>()
        })
    };
    Ok(Preview {
        source,
        markdown: content,
        locations,
        ambiguous,
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Link {
    case_version_id: Uuid,
    location: Value,
}

async fn document(db: &mut Db, a: &Access, did: &str) -> Result<(String, i64, Value)> {
    Ok(sqlx::query_as(
        "SELECT asset_key,revision,body FROM veriq_asset_versions WHERE workspace_id=? AND \
            public_id=? AND kind='REQUIREMENT' AND deleted=0",
    )
    .bind(a.w)
    .bind(did)
    .fetch_one(db)
    .await?)
}

async fn list(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    did: &str,
    selected: Option<&str>,
) -> Result<Response> {
    let (f, n, size, order) = directory::Page::read(r, false)?;
    let (key, revision, current) = document(db, a, did).await?;
    let rows=query(&format!("WITH matches AS (
        SELECT l.id,l.public_id,l.created_at,l.anchor,v.public_id AS cited,p.public_id AS publication,p.id AS \
            pid,p.title,p.revision,
        JSON_EXTRACT(v.body,CONCAT('$.anchors.',JSON_QUOTE(l.anchor))) AS original
        FROM veriq_case_links l JOIN veriq_asset_versions v ON v.workspace_id=l.workspace_id AND v.id=l.version_id
        JOIN veriq_publications p ON p.workspace_id=l.workspace_id AND p.id=l.publication_id
        WHERE l.workspace_id=? AND v.asset_key=? AND v.revision<=? AND v.kind='REQUIREMENT' AND v.deleted=0 AND \
            l.deleted=0 AND p.deleted=0
        AND (? IS NULL OR l.public_id=?) AND LOCATE(LOWER(?),LOWER(CONCAT_WS(' ',p.title,l.anchor)))>0),
        selected AS (SELECT *,ROW_NUMBER() OVER(ORDER BY {order}) AS pos FROM matches ORDER BY {order} LIMIT ? \
            OFFSET ?)
        SELECT counts.n,x.*,
          (SELECT JSON_OBJECT('id',t.public_id,'outcome',t.outcome) FROM veriq_attempts t JOIN veriq_jobs j ON \
            j.id=t.job_id AND j.workspace_id=t.workspace_id
            WHERE j.workspace_id=? AND j.publication_id=x.pid AND j.debug=0 AND j.deleted=0 AND t.deleted=0 AND \
            t.outcome IS NOT NULL ORDER BY t.id DESC LIMIT 1) AS automated,
          (SELECT JSON_OBJECT('id',m.public_id,'outcome',m.outcome) FROM veriq_manual_tests m
            WHERE m.workspace_id=? AND m.publication_id=x.pid AND m.deleted=0 AND m.outcome IS NOT NULL ORDER \
            BY m.id DESC LIMIT 1) AS manual_evidence
        FROM (SELECT COUNT(*) AS n FROM matches) counts LEFT JOIN selected x ON TRUE ORDER BY x.pos"))
        .bind(a
            .w)
        .bind(key)
        .bind(revision)
        .bind(selected)
        .bind(selected)
        .bind(f
            .q
            .trim())
        .bind(size)
        .bind((n-1)*size)
        .bind(a
            .w)
        .bind(a
            .w)
        .fetch_all(&mut *db).await?;
    let total = rows.first().ok_or(BUSY)?.try_get("n")?;
    let mut items = vec![];
    let mut groups: BTreeMap<String, Vec<(usize, String)>> = BTreeMap::new();
    for row in rows {
        let Some(id) = row.try_get::<Option<String>, _>("public_id")? else {
            continue;
        };
        let cited: String = row.try_get("cited")?;
        let anchor: String = row.try_get("anchor")?;
        let status = if cited == did {
            "LINKED"
        } else if current["anchors"][&anchor] == row.try_get::<Value, _>("original")? {
            "UNCHANGED"
        } else {
            "RETEST"
        };
        let mut item = json!({"id":id,"documentId":cited,"caseVersionId":row.try_get::<String,_>("publication")?,
            "caseName":row.try_get::<String,_>("title")?,"version":row.try_get::<i64,_>("revision")?,"status":status});
        for (column, field) in [
            ("automated", "automatedEvidence"),
            ("manual_evidence", "manualEvidence"),
        ] {
            if let Some(value) = row.try_get::<Option<Value>, _>(column)? {
                item[field] = value;
            }
        }
        groups.entry(cited).or_default().push((items.len(), anchor));
        items.push(item);
    }
    // Decode only one cited revision at a time, independent of how many
    // cases reference it. Never infer the original line from revised text.
    for (cited, positions) in groups {
        let old;
        let body = if cited == did {
            &current
        } else {
            old = document(db, a, &cited).await?.2;
            &old
        };
        let locations = preview(body)?.locations;
        for (index, anchor) in positions {
            items[index]["location"] = locations.get(&anchor).ok_or(BUSY)?.clone();
        }
    }
    if selected.is_some() {
        return Ok(response(items.pop().ok_or(MISSING)?));
    }
    Ok(directory::page(items, total, n, size))
}

pub(super) async fn handle(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    did: &str,
    tail: &[&str],
) -> Result<Response> {
    match (r.method, tail) {
        ("GET", []) => list(db, r, a, did, None).await,
        ("POST", []) => {
            let data: Link = parse(r.body)?;
            let body = document(db, a, did).await?.2;
            let preview = preview(&body)?;
            let (anchor, _) = preview
                .locations
                .into_iter()
                .find(|(_, pos)| pos == &data.location)
                .ok_or(INVALID)?;
            checked(!preview.ambiguous.contains(&anchor), INVALID)?;
            let result = veriq_assets::dispatch(
                db,
                a.w,
                a.uid,
                "link-case",
                json!({"requirementId":did,"publicationId":data.case_version_id,"anchor":anchor}),
            )
            .await?;
            let id = result["id"].as_str().ok_or(BUSY)?;
            audit(db, a.w, &a.uid.to_string(), "requirement.link", id, r.rid).await?;
            list(db, r, a, did, Some(id)).await
        }
        ("DELETE", [id]) => {
            checked(r.body.is_empty(), INVALID)?;
            let result = veriq_assets::dispatch(
                db,
                a.w,
                a.uid,
                "unlink-case",
                json!({"parentId":did,"id":id}),
            )
            .await?;
            audit(db, a.w, &a.uid.to_string(), "requirement.unlink", id, r.rid).await?;
            Ok(response(result))
        }
        _ => Err(MISSING),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlapping_filenames_keep_line_numbers_across_json_key_orders() {
        let short = "a.md#line:1";
        let long = "a.md#b.md#line:1";
        for keys in [[short, long], [long, short]] {
            let anchors = json!({(keys[0]):keys[0],(keys[1]):keys[1],"z.md#line:1":"last"});
            for names in [["a.md", "a.md#b.md"], ["a.md#b.md", "a.md"]] {
                let body = json!({
                    "sources":[{"name":names[0]},{"name":names[1]},{"name":"z.md"}],
                    "anchors":anchors
                });
                let result = preview(&body).unwrap();
                for (index, name) in names.iter().enumerate() {
                    let key = format!("{name}#line:1");
                    let line = index + 2;
                    assert_eq!(result.locations[&key], json!({"line":line}));
                    assert_eq!(
                        result.source["lines"][index],
                        json!({"line":line,"text":format!("{name} line:1  {key}")})
                    );
                }
                assert_eq!(result.locations["z.md#line:1"], json!({"line":4}));
                assert_eq!(result.source["lines"].as_array().unwrap().len(), 3);
            }
        }
    }

    #[test]
    fn ambiguous_worksheet_path_retains_the_historical_position() {
        let key = "a.xlsx#b.xlsx#sheet.xml!A1";
        let body = json!({"sources":[{"name":"a.xlsx"},{"name":"a.xlsx#b.xlsx"}],
            "anchors":{(key):"value","a.xlsx#sheet.xml!A2":"other"}});
        let result = preview(&body).unwrap();
        assert_eq!(result.source["lines"].as_array().unwrap().len(), 2);
        assert!(result.markdown.contains("[Ambiguous location]"));
        assert_eq!(result.locations[key], json!({"line":3}));
        assert_eq!(result.ambiguous, BTreeSet::from([key.to_owned()]));
    }
}
