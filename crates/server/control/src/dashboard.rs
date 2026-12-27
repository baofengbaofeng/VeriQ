//! Aggregate a workspace snapshot on one connection. Use the report outcome
//! calculation once per formal run, not once per job, attempt or attachment.
use super::*;
use run_query::{FINAL_ATTEMPTS, OUTCOME, STATE};
use time::Duration;

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Filter {
    period: Option<String>,
    days: Option<i64>,
}

fn buckets(f: &Filter, origin: PlainDateTime, now: PlainDateTime) -> Result<Vec<PlainDateTime>> {
    let days = f.days.unwrap_or(30);
    checked(
        matches!(days, 7 | 30 | 90) && (f.days.is_none() || f.period.is_none()),
        INVALID,
    )?;
    let points = match f.period.as_deref() {
        None => {
            let today = now.date().midnight();
            (0..days).rev().map(|n| today - Duration::days(n)).collect()
        }
        Some("24H") => (1..=24).rev().map(|n| now - Duration::hours(n)).collect(),
        Some("7D" | "30D") => {
            let count = if f.period.as_deref() == Some("7D") {
                7
            } else {
                30
            };
            (1..=count).rev().map(|n| now - Duration::days(n)).collect()
        }
        Some("12M") => (1..=12)
            .rev()
            .map(|n| shift_months(now, -n))
            .collect::<Result<Vec<_>>>()?,
        Some("ALL") => {
            let start = origin.date().replace_day(1).map_err(|_| BUSY)?.midnight();
            let n = u32::try_from(
                (now.year() - start.year()) * 12 + now.month() as i32 - start.month() as i32,
            )
            .map_err(|_| BUSY)?;
            (0..=n)
                .map(|i| shift_months(start, i as i32))
                .collect::<Result<Vec<_>>>()?
        }
        _ => return Err(INVALID),
    };
    Ok(points)
}

fn increment(v: &mut Value, key: &str, count: i64) -> Result<()> {
    v[key] = json!(v[key].as_i64().ok_or(BUSY)? + count);
    Ok(())
}

pub(super) async fn read(db: &mut Db, w: i64, raw: &str) -> Result<Response> {
    let filter: Filter = serde_urlencoded::from_str(raw).map_err(|_| INVALID)?;
    let (created, now): (PlainDateTime, PlainDateTime) = sqlx::query_as(
        "SELECT created_at,UTC_TIMESTAMP(6) FROM veriq_workspaces WHERE id=? AND deleted=0",
    )
    .bind(w)
    .fetch_one(&mut *db)
    .await?;
    let starts = buckets(&filter, created, now)?;
    let start = *starts.first().ok_or(BUSY)?;
    let mut trend: Vec<_> = starts
        .iter()
        .map(|dt| {
            json!({
                "at": timestamp(*dt),
                "day": dt.date(),
                "runs": 0,
                "passed": 0,
                "failed": 0,
                "unstable": 0
            })
        })
        .collect();
    let mut result = json!({"days":filter.days.unwrap_or(if filter.period.as_deref()==Some("7D"){7}else{30}),
        "startAt":timestamp(start),"startDay":start.date(),"asOf":timestamp(now),
        "runs":{"total":0,"finished":0,"passed":0,"failed":0,"unstable":0},
        "manual":{"total":0,"passed":0,"failed":0,"blocked":0},
        "defects":{"total":0,"open":0,"inProgress":0,"readyForRetest":0,"closed":0},
        "requirements":{"total":0,"linked":0}});
    // Roll back each month from the same UTC instant, including at leap days.
    // All counters below observe one statement snapshot at READ COMMITTED.
    let boundaries = starts
        .iter()
        .map(|v| {
            v.format(time::macros::format_description!(
                "[year]-[month]-[day] [hour]:[minute]:[second].[subsecond digits:6]"
            ))
            .expect("DATETIME(6)")
        })
        .collect::<Vec<_>>();
    let rows=query(&format!("WITH scope AS (SELECT CAST(? AS SIGNED) AS w,CAST(? AS DATETIME(6)) AS lo,CAST(? \
            AS DATETIME(6)) AS hi),
        slots AS (SELECT idx,stamp,LEAD(stamp) OVER(ORDER BY idx) AS until_at
           FROM JSON_TABLE(?,'$[*]' COLUMNS(idx FOR ORDINALITY,stamp DATETIME(6) PATH '$')) slots),
        facts AS (SELECT r.id,r.created_at,{STATE} AS phase,{OUTCOME} AS result {FINAL_ATTEMPTS}
            JOIN veriq_runs r ON r.workspace_id=j.workspace_id AND r.id=j.run_id JOIN scope ON \
            r.workspace_id=scope.w
            WHERE r.created_at BETWEEN scope.lo AND scope.hi AND r.deleted=0 AND j.deleted=0 AND j.debug=0
            GROUP BY r.id,r.created_at,t.cancelled),
        counts AS (
            SELECT 'runs' AS category,slots.idx,IF(facts.phase='FINISHED',facts.result,'PENDING') COLLATE \
            utf8mb4_0900_as_cs AS outcome,COUNT(*) AS n
            FROM facts JOIN slots ON facts.created_at>=stamp AND (until_at IS NULL OR \
            facts.created_at<until_at) GROUP BY 1,2,3
            UNION ALL SELECT 'manual',0,COALESCE(m.outcome,'PENDING'),COUNT(*) FROM veriq_manual_tests m
                JOIN scope ON m.workspace_id=scope.w WHERE m.created_at BETWEEN scope.lo AND scope.hi AND \
            m.deleted=0 GROUP BY 1,2,3
            UNION ALL SELECT 'defects',0,d.state,COUNT(*) FROM veriq_defects d JOIN scope ON d.workspace_id=scope.w
                WHERE d.created_at BETWEEN scope.lo AND scope.hi AND d.deleted=0 GROUP BY 1,2,3
            UNION ALL SELECT 'requirements',0,IF(EXISTS(SELECT 1 FROM veriq_case_links c WHERE \
            c.workspace_id=v.workspace_id
                AND c.version_id=v.id AND c.deleted=0),'LINKED','UNLINKED'),COUNT(*) FROM veriq_asset_versions \
            v JOIN scope ON v.workspace_id=scope.w
                WHERE v.kind='REQUIREMENT' AND v.deleted=0 AND NOT EXISTS(SELECT 1 FROM veriq_asset_versions n
                WHERE v.workspace_id=n.workspace_id AND n.asset_key=v.asset_key AND n.kind=v.kind AND \
            n.revision>v.revision AND n.deleted=0)
                GROUP BY 1,2,3)
        SELECT category,CAST(idx AS SIGNED) AS idx,CAST(outcome AS CHAR(32) CHARACTER SET utf8mb4) AS outcome,\
            CAST(n AS SIGNED) AS n FROM counts"))
        .bind(w).bind(start).bind(now).bind(json!(boundaries)).fetch_all(&mut *db).await?;
    for row in rows {
        let channel: &str = row.try_get("category")?;
        let outcome: &str = row.try_get("outcome")?;
        let n: i64 = row.try_get("n")?;
        let totals = &mut result[channel];
        increment(totals, "total", n)?;
        if channel == "runs" {
            let index: i64 = row.try_get("idx")?;
            let slot = trend.get_mut((index - 1) as usize).ok_or(BUSY)?;
            increment(slot, "runs", n)?;
            if outcome != "PENDING" {
                increment(totals, "finished", n)?;
            }
            let key = match outcome {
                "PASSED" => "passed",
                "UNSTABLE" => "unstable",
                "FAILED" | "ERROR" | "INCOMPLETE" => "failed",
                "PENDING" | "CANCELLED" | "SKIPPED" => continue,
                _ => return Err(BUSY),
            };
            increment(slot, key, n)?;
            increment(totals, key, n)?;
        } else {
            let key = match outcome {
                "PENDING" | "UNLINKED" => continue,
                "OPEN" => "open",
                "IN_PROGRESS" => "inProgress",
                "READY_FOR_RETEST" => "readyForRetest",
                "CLOSED" => "closed",
                "PASSED" => "passed",
                "BLOCKED" => "blocked",
                "FAILED" => "failed",
                "LINKED" => "linked",
                _ => return Err(BUSY),
            };
            increment(totals, key, n)?;
        }
    }
    if let Some(period) = filter.period {
        result["period"] = json!(period);
        result["periodTrend"] = Value::Array(trend);
        result["trend"] = json!([]);
    } else {
        for point in &mut trend {
            point.as_object_mut().ok_or(BUSY)?.remove("at");
        }
        result["trend"] = Value::Array(trend);
    }
    Ok(response(result))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn utc_window_boundaries_do_not_accumulate_month_end_rounding() {
        let now: PlainDateTime = time::macros::datetime!(2024-03-31 08:15:10);
        let first: PlainDateTime = time::macros::datetime!(2023-11-30 12:00:00);
        let filter = |period: &str| Filter {
            period: Some(period.to_string()),
            days: None,
        };
        let months = buckets(&filter("12M"), first, now).unwrap();
        assert_eq!(months.len(), 12);
        assert_eq!(months[11], time::macros::datetime!(2024-02-29 08:15:10));
        assert_eq!(months[10], time::macros::datetime!(2024-01-31 08:15:10));
        assert_eq!(months[0], time::macros::datetime!(2023-03-31 08:15:10));
        let all = buckets(&filter("ALL"), first, now).unwrap();
        assert_eq!(all.len(), 5);
        assert_eq!(all[0], time::macros::datetime!(2023-11-01 00:00:00));
        assert_eq!(all[4], time::macros::datetime!(2024-03-01 00:00:00));
        let hours = buckets(&filter("24H"), first, now).unwrap();
        assert_eq!(hours.len(), 24);
        assert_eq!(now - hours[0], Duration::days(1));
        assert_eq!(now - hours[23], Duration::hours(1));
    }
}
