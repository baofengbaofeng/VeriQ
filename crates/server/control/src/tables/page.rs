use super::*;
use collection::{envelope, pagination};
use std::collections::BTreeSet;
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct Page {
    revision: i64,
    page: Option<i64>,
    size: Option<i64>,
    q: String,
    sort: String,
    row_type: Option<String>,
    choice_field: Option<String>,
    step_index: Option<i64>,
    exact_choice: Option<String>,
}

struct Scope {
    category: &'static str,
    comparison: &'static str,
    step: i64,
}

impl Page {
    fn scope(&self, kind: &str, steps: i64) -> Result<Scope> {
        if let Some(name) = &self.row_type {
            checked(
                kind == "FORM_ROWS" && !name.is_empty() && name.chars().count() <= 64,
                INVALID,
            )?;
        }
        if kind != "EDITOR_CHOICES" {
            checked(
                self.step_index.is_none()
                    && self.choice_field.is_none()
                    && self.exact_choice.is_none(),
                INVALID,
            )?;
            return Ok(Scope {
                category: "TRUE",
                comparison: "TRUE",
                step: 0,
            });
        }
        checked(self.sort.is_empty(), INVALID)?;
        let field = self.choice_field.as_deref().ok_or(INVALID)?;
        let global = matches!(field, "bindings" | "checkpoints" | "parameters");
        checked(
            if global {
                self.step_index.is_none()
            } else {
                self.step_index.is_some_and(|v| (0..steps).contains(&v))
            },
            INVALID,
        )?;
        let category = match field {
            "pages" | "afterPages" => "category='page'",
            "sources" => "category IN ('requests','responses')",
            "bindings" => "category='bindings'",
            "parameters" => "category='parameters'",
            "checkpoints" => "category='checkpoints'",
            "requests" => "category='requests'",
            "responses" => "category='responses'",
            "network" => "category='network'",
            _ => return Err(INVALID),
        };
        let comparison = match field {
            "pages" => "step_no<target",
            "afterPages" => "step_no<=target",
            _ if global => "TRUE",
            _ => "step_no=target",
        };
        Ok(Scope {
            category,
            comparison,
            step: self.step_index.unwrap_or(0),
        })
    }
    fn sort(&self, kind: &str) -> Result<(String, Vec<String>)> {
        let mut terms = vec![];
        let mut seen = BTreeSet::new();
        let mut bindings = vec![];
        if !self.sort.is_empty() {
            for term in self.sort.split(',') {
                let (name, dir) = term.split_once(':').ok_or(INVALID)?;
                checked(
                    seen.len() < 16 && seen.insert(name) && matches!(dir, "asc" | "desc"),
                    INVALID,
                )?;
                let column = match (kind, name) {
                    (_, "position") => "pos",
                    ("FORM_ROWS", "type") => "row_type",
                    ("FORM_ROWS", "exact") => "JSON_UNQUOTE(JSON_EXTRACT(val,'$.exact'))",
                    ("DATASET_ROWS", key) => {
                        let path = if key == "order" {
                            "$.row.order".to_owned()
                        } else {
                            let field = key.strip_prefix("value.").ok_or(INVALID)?;
                            veriq_assets::public_field(field)?;
                            format!("$.row.values.{}", json!(field))
                        };
                        bindings.extend([path.clone(), path]);
                        "CASE WHEN JSON_TYPE(JSON_EXTRACT(val,?)) IN ('BOOLEAN','DOUBLE','INTEGER') THEN \
                                CAST(JSON_EXTRACT(val,?) AS DOUBLE) END"
                    }
                    _ => return Err(INVALID),
                };
                terms.push(format!("{column} {dir}"));
            }
        }
        if !seen.contains("position") {
            terms.push("pos ASC".to_string());
        }
        Ok((terms.join(","), bindings))
    }
}

pub(crate) async fn read(db: &mut Db, r: &Request<'_>, a: &Access, id: &str) -> Result<Response> {
    if r.method == "DELETE"
        && r.query.is_empty()
        && query(
            "DELETE FROM veriq_http_preview_samples WHERE \
            workspace_id=? AND created_by=? AND public_id=?",
        )
        .bind(a.w)
        .bind(a.uid)
        .bind(id)
        .execute(&mut *db)
        .await?
        .rows_affected()
            == 1
    {
        return Ok(StatusCode::NO_CONTENT.into_response());
    }
    let context = lock(db, a, id).await?;
    let pk: i64 = context.try_get("id")?;
    if r.method == "DELETE" {
        checked(r.query.is_empty(), INVALID)?;
        query("DELETE FROM veriq_editor_queries WHERE id=?")
            .bind(pk)
            .execute(&mut *db)
            .await?;
        return Ok(StatusCode::NO_CONTENT.into_response());
    }
    let f: Page = serde_urlencoded::from_str(r.query).map_err(|_| INVALID)?;
    checked(f.revision > 0, INVALID)?;
    checked(context.try_get::<i64, _>("revision")? == f.revision, STALE)?;
    let kind: &str = context.try_get("kind")?;
    let (page, size) = pagination(f.page, f.size, &f.q)?;
    let Scope {
        category,
        comparison,
        step,
    } = f.scope(kind, i64::from(context.try_get::<i32, _>("step_count")?))?;
    let (sort, bindings) = f.sort(kind)?;
    let editor = kind == "EDITOR_CHOICES";
    let extra = if editor {
        ",category VARCHAR(16) PATH '$[1][0]',step_no INT PATH '$[1][1]',label MEDIUMTEXT PATH '$[1][2]'"
    } else {
        ""
    };
    let exact = if editor {
        " AND (? IS NULL OR BINARY label=BINARY ?)"
    } else {
        ""
    };
    // Sort and page ordinals, then retrieve just the selected JSON values.
    let sql=format!("WITH expanded AS (
        SELECT b.id AS part,b.first_position+x.idx AS pos,x.*,? AS target FROM veriq_editor_query_parts b
        JOIN JSON_TABLE(b.entries,'$[*]' COLUMNS(idx FOR ORDINALITY,val JSON PATH '$[1]',
             term MEDIUMTEXT PATH '$[2]',row_type VARCHAR(256) PATH '$[1].type'{extra})) x
        WHERE b.workspace_id=? AND b.query_id=? AND b.deleted=0),
        eligible AS (SELECT * FROM expanded WHERE {category} AND {comparison} {exact}
            AND (? IS NULL OR row_type=?) AND LOCATE(?,term)>0),
        selected AS (SELECT part,idx,ROW_NUMBER() OVER(ORDER BY {sort}) AS rn FROM eligible ORDER BY rn LIMIT ? \
            OFFSET ?)
        SELECT counts.n,JSON_EXTRACT(b.entries,CONCAT('$[',s.idx-1,']')) AS payload
            FROM (SELECT COUNT(*) n FROM eligible) counts LEFT JOIN selected s ON TRUE
            LEFT JOIN veriq_editor_query_parts b ON b.id=s.part ORDER BY s.rn");
    let mut stmt = query(&sql).bind(step).bind(a.w).bind(pk);
    if editor {
        stmt = stmt.bind(&f.exact_choice).bind(&f.exact_choice);
    }
    let q = f.q.to_lowercase();
    stmt = stmt.bind(&f.row_type).bind(&f.row_type).bind(&q);
    for value in bindings {
        stmt = stmt.bind(value);
    }
    let rows = stmt
        .bind(size)
        .bind((page - 1) * size)
        .fetch_all(&mut *db)
        .await?;
    let total = rows.first().ok_or(BUSY)?.try_get("n")?;
    let mut items = Vec::new();
    for row in rows {
        if let Some(mut item) = row.try_get::<Option<Value>, _>("payload")? {
            let value = if editor {
                item[1][2].take()
            } else {
                item[1].take()
            };
            items.push(json!({"id":item[0],"value":value}));
        }
    }
    query(
        "UPDATE veriq_editor_queries SET expires_at=UTC_TIMESTAMP(6)+INTERVAL 30 MINUTE WHERE id=?",
    )
    .bind(pk)
    .execute(db)
    .await?;
    let mut payload = envelope(items, page, size, total);
    payload["revision"] = json!(f.revision);
    Ok(response(payload))
}
