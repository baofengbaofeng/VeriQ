//! Workspace billing aggregates contain no prompt or model text. Sensitive
//! details require the original principal and a still-enabled provider revision.
use super::*;
use sqlx::{MySql, QueryBuilder};
use time::Duration as TimeDelta;

const STATES: [&str; 6] = [
    "RUNNING",
    "FAILED",
    "SUCCEEDED",
    "REVIEWED",
    "REJECTED",
    "CANCELLED",
];
const PURPOSES: [&str; 7] = [
    "CASE_DRAFT",
    "BOUNDARY_SUGGESTION",
    "CONNECTION_TEST",
    "FAILURE_ANALYSIS",
    "REQUIREMENT_PARSE",
    "AGENT_CHAT",
    "AGENT_TASK",
];
// Project billing metadata only. Never select an Agent prompt, answer, context hash,
// tool results or private routing data into a generation receipt.
const FIELDS: &str = "SELECT g.*,d.context_json,d.result,d.pricing,a.public_id actor,
 LEFT(COALESCE(NULLIF(u.display_name,''),a.email),160) caller,
 p.public_id pid,p.enabled,p.deleted retired,p.revision current_revision,p.settings";

fn ledger(q: &mut QueryBuilder<'static, MySql>, w: i64, details: bool) {
    q.push(" FROM (
        SELECT id,public_id,workspace_id,created_by,created_at,provider_id,provider_revision,
               request_key,purpose,state,reserved_micros,cost_micros,input_tokens,output_tokens,
               0 AS agent,NULL AS error_code
        FROM veriq_workspace_generations WHERE deleted=0 AND workspace_id=")
        .push_bind(w)
        .push(" UNION ALL
        SELECT id,public_id,workspace_id,created_by,created_at,provider_id,provider_revision,
               public_id,IF(routing->>'$.taskId' IS NULL,'AGENT_CHAT','AGENT_TASK'),
               IF(state='COMPLETED','SUCCEEDED',state),
               reserved_micros,cost_micros,input_tokens,output_tokens,1,error_code
        FROM veriq_assistant_turns WHERE deleted=0 AND workspace_id=")
        .push_bind(w)
        .push(") g JOIN veriq_workspace_providers p ON p.workspace_id=g.workspace_id AND p.id=g.provider_id
               JOIN veriq_accounts a ON a.id=g.created_by
               LEFT JOIN veriq_account_profiles u ON u.account_id=a.id AND u.deleted=0");
    if details {
        q.push(" LEFT JOIN veriq_workspace_generations d ON g.agent=0 AND d.workspace_id=g.workspace_id AND d.id=g.id");
    }
    q.push(" WHERE g.workspace_id=").push_bind(w);
}
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
struct Filter {
    page: Option<i64>,
    size: Option<i64>,
    q: String,
    sort: String,
    period: String,
    caller: String,
    purpose: String,
    status: String,
    statuses: String,
    actor_id: Option<Uuid>,
    #[serde(default, with = "veriq_clock::option")]
    from_at: Option<time::OffsetDateTime>,
    #[serde(default, with = "veriq_clock::option")]
    to_at: Option<time::OffsetDateTime>,
    cost_min: Option<String>,
    cost_max: Option<String>,
}

fn amount(v: &str) -> Result<i64> {
    let (whole, part) = v.split_once('.').unwrap_or((v, ""));
    checked(
        !whole.is_empty()
            && whole.len() <= 13
            && !v.ends_with('.')
            && part.len() <= 6
            && whole
                .bytes()
                .chain(part.bytes())
                .all(|v| v.is_ascii_digit()),
        INVALID,
    )?;
    format!("{whole}{part:0<6}").parse().map_err(|_| INVALID)
}

fn buckets(
    period: &str,
    now: PlainDateTime,
    start: Option<PlainDateTime>,
) -> Result<Vec<PlainDateTime>> {
    let day = now.date().midnight();
    let hour = day + TimeDelta::hours(now.hour() as i64);
    let month = day.replace_day(1).map_err(|_| BUSY)?;
    Ok(match period {
        "12M" | "ALL" => {
            let start = start.unwrap_or(month);
            let n = if period == "12M" {
                12
            } else {
                (month.year() - start.year()) * 12 + month.month() as i32 - start.month() as i32 + 1
            };
            (0..n)
                .rev()
                .map(|i| shift_months(month, -i))
                .collect::<Result<Vec<_>>>()?
        }
        "7D" | "30D" => (0..if period == "7D" { 7 } else { 30 })
            .rev()
            .map(|i| day - TimeDelta::days(i))
            .collect(),
        "24H" => (0..24).rev().map(|i| hour - TimeDelta::hours(i)).collect(),
        _ => return Err(INVALID),
    })
}

impl Filter {
    fn query(
        &self,
        sql: impl Into<String>,
        details: bool,
        w: i64,
        now: PlainDateTime,
    ) -> Result<QueryBuilder<'static, MySql>> {
        let mut q = QueryBuilder::new(sql);
        ledger(&mut q, w, details);
        q.push(" AND g.created_at<=").push_bind(now);
        if self.period != "ALL" {
            let start = buckets(&self.period, now, None)?[0];
            q.push(" AND g.created_at>=").push_bind(start);
        }
        checked(
            !self.status.contains(',') && self.caller.chars().count() <= 254,
            INVALID,
        )?;
        for (col, v, allowed) in [
            ("g.state", &self.status, STATES.as_slice()),
            ("g.state", &self.statuses, &STATES),
            ("g.purpose", &self.purpose, &PURPOSES),
        ] {
            selection(v, allowed)?;
            if !v.is_empty() {
                q.push(" AND FIND_IN_SET(")
                    .push(col)
                    .push(",")
                    .push_bind(v.clone())
                    .push(")>0");
            }
        }
        if !self.q.is_empty() {
            q.push(" AND LOCATE(LOWER(").push_bind(self.q.clone()).push(
                "),LOWER(CONCAT_WS(' ',g.purpose,g.state,\
                    DATE_FORMAT(g.created_at,'%Y-%m-%dT%H:%i:%s.%fZ'))))>0",
            );
        }
        if let Some(actor) = self.actor_id {
            q.push(" AND a.public_id=").push_bind(actor.to_string());
        }
        if !self.caller.is_empty() {
            q.push(" AND LOCATE(LOWER(")
                .push_bind(self.caller.clone())
                .push(
                    "),LOWER(CONCAT_WS(' ',a.public_id,\
                    COALESCE(NULLIF(u.display_name,''),a.email))))>0",
                );
        }
        checked(
            self.from_at.zip(self.to_at).is_none_or(|(l, h)| l < h),
            INVALID,
        )?;
        if let Some(l) = self.from_at {
            q.push(" AND g.created_at>=")
                .push_bind(veriq_clock::plain(l));
        }
        if let Some(h) = self.to_at {
            q.push(" AND g.created_at<")
                .push_bind(veriq_clock::plain(h));
        }
        let lo = self.cost_min.as_deref().map(amount).transpose()?;
        let hi = self.cost_max.as_deref().map(amount).transpose()?;
        checked(lo.zip(hi).is_none_or(|(l, h)| l <= h), INVALID)?;
        if let Some(lo) = lo {
            q.push(" AND g.cost_micros>=").push_bind(lo);
        }
        if let Some(hi) = hi {
            q.push(" AND g.cost_micros<=").push_bind(hi);
        }
        Ok(q)
    }
}

async fn usage(db: &mut Db, w: i64, f: &Filter, now: PlainDateTime) -> Result<Value> {
    // Rebuild the SELECT prefix with a fixed format. All filter values remain bound.
    let sql = match f.period.as_str() {
        "24H" => "%Y-%m-%d %H:00:00",
        "ALL" | "12M" => "%Y-%m-01 00:00:00",
        _ => "%Y-%m-%d 00:00:00",
    };
    let mut q=f.query(format!("SELECT CAST(DATE_FORMAT(g.created_at,'{sql}') AS DATETIME) bucket,\
            CAST(COALESCE(SUM(g.cost_micros),0) AS SIGNED) spent,CAST(COALESCE(SUM(g.input_tokens),0) AS \
            SIGNED) inputs,CAST(COALESCE(SUM(g.output_tokens),0) AS SIGNED) outputs"),false,w,now)?;
    q.push(" GROUP BY bucket ORDER BY bucket");
    let rows = q.build().fetch_all(db).await?;
    let first = rows.first().map(|r| r.get("bucket"));
    let points = buckets(&f.period, now, first)?
        .into_iter()
        .map(|at| {
            let mut point =
                json!({"at":timestamp(at),"costUsd":0,"inputTokens":0,"outputTokens":0});
            if let Ok(i) = rows.binary_search_by_key(&at, |r| r.get("bucket")) {
                let row = &rows[i];
                point["costUsd"] = json!(usd(row.get("spent")));
                point["inputTokens"] = json!(row.get::<i64, _>("inputs"));
                point["outputTokens"] = json!(row.get::<i64, _>("outputs"));
            }
            point
        })
        .collect::<Vec<_>>();
    Ok(json!({"period":f.period,"points":points}))
}

fn present(row: &MySqlRow, a: &Access, wid: &str) -> Result<Value> {
    let agent = row.get::<i64, _>("agent") == 1;
    let mut dto = if agent {
        calls::billing(row, row.try_get("pid")?)?
    } else {
        calls::receipt(row, row.try_get("pid")?)?
    };
    dto["actorId"] = json!(row.try_get::<String, _>("actor")?);
    dto["actorName"] = json!(row.try_get::<String, _>("caller")?);
    let reveal = row.get::<i64, _>("created_by") == a.uid
        && row.get::<i8, _>("enabled") == 1
        && row.get::<i8, _>("retired") == 0
        && row.get::<i64, _>("current_revision") == row.get::<i64, _>("provider_revision")
        && transport::approved(wid, &row.try_get("settings")?).is_ok();
    if agent {
        if reveal && let Some(code) = row.try_get::<Option<String>, _>("error_code")? {
            dto["errorCode"] = json!(code);
        }
        return Ok(dto);
    }
    if !reveal {
        let fields = dto.as_object_mut().ok_or(BUSY)?;
        for field in [
            "context",
            "provenance",
            "original",
            "output",
            "resourceId",
            "resourceState",
            "revision",
            "diagnostics",
        ] {
            fields.remove(field);
        }
        dto["errorCode"] = json!("AI_OUTPUT_WITHHELD");
    }
    Ok(dto)
}
pub(super) async fn detail(db: &mut Db, a: &Access, wid: &str, gid: &str) -> Result<Value> {
    let mut q = QueryBuilder::new(FIELDS);
    ledger(&mut q, a.w, true);
    q.push(" AND g.public_id=").push_bind(gid.to_owned());
    let row = q.build().fetch_one(db).await?;
    present(&row, a, wid)
}
pub(super) async fn read(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    wid: &str,
    tail: &[&str],
) -> Result<Value> {
    let uid = auth::actor(db, r).await?;
    checked(
        a.uid == uid && auth::access(db, uid, wid).await?.w == a.w,
        FORBIDDEN,
    )?;
    if let [id] = tail
        && *id != "usage"
    {
        checked(r.query.is_empty(), INVALID)?;
        return detail(db, a, wid, id).await;
    }
    checked(matches!(tail, [] | ["usage"]), MISSING)?;
    let mut f: Filter = serde_urlencoded::from_str(r.query).map_err(|_| INVALID)?;
    if f.period.is_empty() {
        f.period = "ALL".to_owned();
    }
    let (page, n) = pagination(f.page, f.size, &f.q)?;
    let now: PlainDateTime = query_scalar("SELECT UTC_TIMESTAMP(6)")
        .fetch_one(&mut *db)
        .await?;
    if !tail.is_empty() {
        checked(
            f.page.is_none() && f.size.is_none() && f.sort.is_empty(),
            INVALID,
        )?;
        return usage(db, a.w, &f, now).await;
    }
    let sort = order(
        &f.sort,
        &[
            ("createdAt", "g.created_at"),
            ("purpose", "g.purpose"),
            ("status", "g.state"),
            ("inputTokens", "g.input_tokens"),
            ("outputTokens", "g.output_tokens"),
            ("cost", "g.cost_micros"),
        ],
        if f.sort.is_empty() {
            "g.created_at DESC,g.agent DESC,g.id DESC"
        } else {
            "g.agent DESC,g.id DESC"
        },
    )?;
    let total: i64 = f
        .query("SELECT COUNT(*)", false, a.w, now)?
        .build_query_scalar()
        .fetch_one(&mut *db)
        .await?;
    let mut q = f.query(FIELDS, true, a.w, now)?;
    q.push(" ORDER BY ")
        .push(sort)
        .push(" LIMIT ")
        .push_bind(n)
        .push(" OFFSET ")
        .push_bind((page - 1) * n);
    let rows = q.build().fetch_all(db).await?;
    let items = rows
        .iter()
        .map(|row| present(row, a, wid))
        .collect::<Result<Vec<_>>>()?;
    Ok(envelope(items, page, n, total))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_hours_stay_on_utc_boundaries() {
        for now in [
            time::macros::datetime!(2026-03-01 00:00),
            time::macros::datetime!(2026-03-08 07:35),
            time::macros::datetime!(2026-11-01 06:35),
        ] {
            let times = buckets("24H", now, None).unwrap();
            assert_eq!(times.len(), 24);
            let end = now.replace_minute(0).unwrap();
            assert_eq!(times[0], end - TimeDelta::hours(23));
            assert_eq!(times[23], end);
        }
    }
}
