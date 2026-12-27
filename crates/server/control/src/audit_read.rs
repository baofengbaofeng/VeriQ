//! All audit views, including suggestions and aggregates, read the same
//! transaction and enforce the same scope before paging or filtering.
use super::*;
use sqlx::{MySql, QueryBuilder};
use std::collections::BTreeMap;
use time::{Date, Duration as TimeDelta, OffsetDateTime};

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
struct Filters {
    page: Option<i64>,
    size: Option<i64>,
    q: String,
    sort: String,
    period: Option<String>,
    field: Option<String>,
    workspace_id: Option<Uuid>,
    actor_id: Option<String>,
    actor_ids: Option<String>,
    source: Option<String>,
    sources: Option<String>,
    outcome: Option<String>,
    outcomes: Option<String>,
    from: Option<Date>,
    to: Option<Date>,
    #[serde(default, with = "veriq_clock::option")]
    from_at: Option<OffsetDateTime>,
    #[serde(default, with = "veriq_clock::option")]
    to_at: Option<OffsetDateTime>,
}
fn midnight(date: Date) -> PlainDateTime {
    date.midnight()
}
// The caller supplies the clock once so that the same upper bound applies
// to results, facet counts and trends. Absolute timestamps and UTC dates
// are alternate representations of each endpoint, never simultaneous ones.
// A year follows calendar months and clamps leap day to the target month.
fn window(f: &mut Filters, now: PlainDateTime) -> Result<()> {
    checked(
        !(f.from.is_some() && f.from_at.is_some() || f.to.is_some() && f.to_at.is_some()),
        INVALID,
    )?;
    if let Some(date) = f.from {
        f.from_at = Some(midnight(date).assume_utc());
    }
    if let Some(date) = f.to {
        f.to_at = Some(midnight(date).assume_utc());
    }
    let days = match f.period.as_deref() {
        None | Some("ALL") => None,
        Some("24H") => Some(1),
        Some("7D") => Some(7),
        Some("30D") => Some(30),
        Some("12M") => Some(366),
        _ => return Err(INVALID),
    };
    if let Some(days) = days {
        let end = *f.to_at.get_or_insert(now.assume_utc());
        let start = if days == 366 {
            Some(shift_months(veriq_clock::plain(end), -12)?.assume_utc())
        } else {
            end.checked_sub(TimeDelta::days(days))
        };
        let first = *f.from_at.get_or_insert(start.ok_or(INVALID)?);
        checked(
            end - first <= TimeDelta::days(if days == 1 { 1 } else { days + 1 }),
            INVALID,
        )?;
    }
    for bound in [f.from_at, f.to_at].into_iter().flatten() {
        checked((1000..=9999).contains(&bound.year()), INVALID)?;
    }
    checked(
        !matches!((f.from_at,f.to_at),(Some(a),Some(b)) if a>=b),
        INVALID,
    )
}
// Validate the entire comma-separated field before constructing SQL.
// A singular value cannot contain a second choice. Actor filters have
// an open UUID domain while outcomes and sources have closed vocabularies.
// Never discard an invalid term, since that can widen the selected set.
fn choices<'a>(
    single: &'a Option<String>,
    many: &'a Option<String>,
    allowed: &[&str],
) -> Result<Vec<&'a str>> {
    checked(single.is_none() || many.is_none(), INVALID)?;
    let Some(s) = single.as_ref().or(many.as_ref()) else {
        return Ok(vec![]);
    };
    let values: Vec<_> = s.split(',').collect();
    checked(
        values.len() <= 100
            && (single.is_none() || values.len() == 1)
            && values.iter().all(|v| {
                if allowed.is_empty() {
                    Uuid::parse_str(v).is_ok()
                } else {
                    allowed.contains(v)
                }
            }),
        INVALID,
    )?;
    Ok(values)
}

// Never return database keys, request fingerprints, delivery identifiers or
// raw request context. Some system actions have no public account principal.
// Only an acknowledged delivery is a success. Unrecognized worker states
// also stay out of the ordinary audit view until they can be classified.
const RECORDS:&str="WITH records AS (
 SELECT o.public_id AS pid,o.workspace_id,o.source,o.action,o.occurred_at AS seen,
 CASE SUBSTRING_INDEX(o.action,'.',2) WHEN 'ui.403' THEN 'denied' WHEN 'desktop.403' THEN 'denied'
 WHEN 'ui.499' THEN 'aborted' WHEN 'desktop.499' THEN 'aborted'
 WHEN 'ui.400' THEN 'failure' WHEN 'desktop.400' THEN 'failure' ELSE 'success' END AS outcome,
 o.account_id,NULL AS device,NULL AS target FROM veriq_client_observations o WHERE o.deleted=0
 UNION ALL
 SELECT e.public_id,e.workspace_id,'domain',e.operation,e.created_at,
 CASE WHEN e.operation IN ('FAILED','attempt.expired','delivery.DEAD') THEN 'failure'
 WHEN e.operation IN ('delivery.SENDING','delivery.RETRY') THEN 'pending'
 WHEN e.operation='delivery.SENT' THEN 'success'
 WHEN e.operation LIKE 'delivery.%' THEN 'unknown'
 ELSE 'success' END,
 COALESCE(a.id,internal_actor.id),d.public_id,IF(IS_UUID(e.target),e.target,NULL)
 FROM veriq_audit_events e LEFT JOIN veriq_accounts a ON a.public_id=e.actor
 LEFT JOIN veriq_accounts internal_actor ON internal_actor.id=CAST(IF(e.actor REGEXP '^[0-9]{1,18}$',e.actor,\
        NULL) AS UNSIGNED)
 LEFT JOIN veriq_runtimes d ON d.workspace_id=e.workspace_id AND d.public_id=e.actor WHERE e.deleted=0
 UNION ALL
 SELECT e.public_id,NULL,'domain',e.operation,e.created_at,'success',e.actor_id,NULL,t.public_id
 FROM veriq_administration_events e JOIN veriq_accounts t ON t.id=e.target_id WHERE e.deleted=0
), visible AS (
 SELECT r.pid,r.source,r.action,r.seen,r.outcome,r.target,COALESCE(a.public_id,r.device) AS actor,
 p.display_name AS actor_name,w.name AS workspace_name,w.public_id AS wid
 FROM records r LEFT JOIN veriq_workspaces w ON w.id=r.workspace_id
 LEFT JOIN veriq_accounts a ON a.id=r.account_id LEFT JOIN veriq_account_profiles p ON p.account_id=a.id AND \
        p.deleted=0
 WHERE TRUE";

// The read model also exposes worker delivery states. The client event
// endpoint keeps its own input vocabulary and cannot submit those states.
const OUTCOMES: &[&str] = &[
    "success", "failure", "denied", "aborted", "pending", "unknown",
];

struct View<'a> {
    f: &'a Filters,
    security: bool,
    scope: Option<String>,
    actors: Vec<&'a str>,
    sources: Vec<&'a str>,
    outcomes: Vec<&'a str>,
}
impl View<'_> {
    fn sql(&self, select: &str) -> QueryBuilder<'static, MySql> {
        let mut q = QueryBuilder::new(RECORDS);
        if !self.security {
            q.push(" AND r.outcome='success'");
        }
        if let Some(w) = &self.scope {
            q.push(" AND w.public_id=").push_bind(w.clone());
        }
        q.push("), filtered AS (SELECT * FROM visible WHERE TRUE");
        for (key, items) in [
            ("actor", &self.actors),
            ("source", &self.sources),
            ("outcome", &self.outcomes),
        ] {
            if !items.is_empty() {
                q.push(" AND ").push(key).push(" IN (");
                let mut list = q.separated(",");
                for v in items {
                    list.push_bind((*v).to_string());
                }
                q.push(")");
            }
        }
        if let Some(t) = self.f.from_at {
            q.push(" AND seen>=").push_bind(veriq_clock::plain(t));
        }
        if let Some(t) = self.f.to_at {
            q.push(" AND seen<").push_bind(veriq_clock::plain(t));
        }
        if self.f.field.is_none() && !self.f.q.is_empty() {
            q.push(" AND LOCATE(LOWER(")
                .push_bind(self.f.q.clone())
                .push("),LOWER(CONCAT_WS(' ',action,actor,target)))>0");
        }
        q.push(") ").push(select);
        q
    }
}

async fn series(
    view: &View<'_>,
    db: &mut Db,
    unit: &str,
    first: Option<PlainDateTime>,
    end: Option<PlainDateTime>,
) -> Result<Vec<Value>> {
    let format = match unit {
        "hour" => "%Y-%m-%d %H:00:00",
        "month" => "%Y-%m-01 00:00:00",
        _ => "%Y-%m-%d 00:00:00",
    };
    let mut q = view.sql(&format!(
        "SELECT CAST(DATE_FORMAT(seen,'{format}') AS DATETIME) AS bucket,COUNT(*) AS n \
            FROM filtered WHERE TRUE"
    ));
    if let Some(t) = first {
        q.push(" AND seen>=").push_bind(t);
    }
    if let Some(t) = end {
        q.push(" AND seen<").push_bind(t);
    }
    q.push(" GROUP BY bucket ORDER BY bucket");
    let mut points: BTreeMap<PlainDateTime, i64> = q
        .build()
        .fetch_all(db)
        .await?
        .iter()
        .map(|r| (r.get("bucket"), r.get("n")))
        .collect();
    if let (Some(t), Some(end)) = (first, end) {
        let mut at = match unit {
            "hour" => t.date().with_hms(t.hour(), 0, 0).map_err(|_| INVALID)?,
            "month" => midnight(t.date().replace_day(1).map_err(|_| INVALID)?),
            _ => midnight(t.date()),
        };
        while at < end {
            points.entry(at).or_default();
            at = match unit {
                "hour" => at.checked_add(TimeDelta::hours(1)).ok_or(INVALID)?,
                "month" => shift_months(at, 1)?,
                _ => at.checked_add(TimeDelta::days(1)).ok_or(INVALID)?,
            };
        }
    }
    Ok(points
        .into_iter()
        .map(|(at, count)| {
            if unit == "daily" {
                json!({"date":at.date(),"count":count})
            } else {
                json!({"at":timestamp(at),"count":count})
            }
        })
        .collect())
}

/// Resolve audit scope from the authenticated employee and requested route.
/// All query variants, including distinct suggestions and chart bins, use
/// the same authorization predicates. An event whose delivery status is
/// uncertain must not become a visible success for ordinary members.
pub(super) async fn read(
    db: &mut Db,
    r: &Request<'_>,
    uid: i64,
    wid: Option<&str>,
    options: bool,
) -> Result<Response> {
    let mut f: Filters = serde_urlencoded::from_str(r.query).map_err(|_| INVALID)?;
    let mut security = true;
    let scope = if let Some(id) = wid {
        let access = auth::access(db, uid, id).await?;
        checked(access.audit, FORBIDDEN)?;
        security = access.security_audit;
        checked(f.workspace_id.is_none(), INVALID)?;
        Some(id.to_string())
    } else {
        checked(
            r.employee.is_none()
                && query(
                    "SELECT id FROM veriq_account_profiles WHERE account_id=? AND \
                system_admin=1 AND deleted=0 FOR SHARE",
                )
                .bind(uid)
                .fetch_optional(&mut *db)
                .await?
                .is_some(),
            FORBIDDEN,
        )?;
        f.workspace_id.map(|u| u.to_string())
    };
    let (page, size) = (f.page.unwrap_or(1), f.size.unwrap_or(25));
    checked(
        (1..=10_000_000).contains(&page)
            && (1..=100).contains(&size)
            && f.q.len() <= 512
            && options == f.field.is_some(),
        INVALID,
    )?;
    let dir = match f.sort.as_str() {
        "" | "createdAt:desc" => "DESC",
        "createdAt:asc" => "ASC",
        _ => return Err(INVALID),
    };
    let now: PlainDateTime = query_scalar("SELECT UTC_TIMESTAMP(6)")
        .fetch_one(&mut *db)
        .await?;
    window(&mut f, now)?;
    let allowed_sources = if scope.is_some() {
        routes::WORKSPACE_AUDIT_SOURCES
    } else {
        routes::SYSTEM_AUDIT_SOURCES
    };
    let sources = choices(&f.source, &f.sources, allowed_sources)?;
    checked(
        sources.len() <= allowed_sources.len()
            && sources
                .iter()
                .enumerate()
                .all(|(i, source)| !sources[..i].contains(source)),
        INVALID,
    )?;
    let view = View {
        f: &f,
        security,
        scope,
        actors: choices(&f.actor_id, &f.actor_ids, &[])?,
        sources,
        outcomes: choices(&f.outcome, &f.outcomes, OUTCOMES)?,
    };
    let mut items = Vec::new();
    let offset = (page - 1) * size;
    if let Some(field) = &f.field {
        let (key, name) = match field.as_str() {
            "actor" => ("actor", "actor_name"),
            "workspace" => ("wid", "workspace_name"),
            _ => return Err(INVALID),
        };
        let select = |columns: &str| {
            let mut q = view.sql(&format!(
                "SELECT {columns} FROM filtered WHERE {key} IS NOT NULL AND LOCATE(LOWER("
            ));
            q.push_bind(f.q.clone())
                .push(format!("),LOWER(CONCAT_WS(' ',{key},{name})))>0"));
            q
        };
        let total: i64 = select(&format!("COUNT(DISTINCT {key})"))
            .build_query_scalar()
            .fetch_one(&mut *db)
            .await?;
        let rows = select(&format!("{key} AS ident,MAX({name}) AS label"))
            .push(format!(" GROUP BY {key} ORDER BY label,ident LIMIT "))
            .push_bind(size)
            .push(" OFFSET ")
            .push_bind(offset)
            .build()
            .fetch_all(&mut *db)
            .await?;
        for row in rows {
            items.push(json!({"id":row.get::<String,_>("ident"),"name":row.get::<Option<String>,_>("label")}));
        }
        return Ok(response(
            json!({"items":items,"total":total,"page":page,"size":size,"totalPages":(total+size-1)/size}),
        ));
    }
    let total: i64 = view
        .sql("SELECT COUNT(*) FROM filtered")
        .build_query_scalar()
        .fetch_one(&mut *db)
        .await?;
    let rows = view
        .sql(&format!(
            "SELECT * FROM filtered ORDER BY seen {dir},pid {dir} LIMIT "
        ))
        .push_bind(size)
        .push(" OFFSET ")
        .push_bind(offset)
        .build()
        .fetch_all(&mut *db)
        .await?;
    for row in rows {
        let optional = |key: &str| row.get::<Option<String>, _>(key);
        items.push(json!({
            "id": row.get::<String,_>("pid"),
            "actorId": optional("actor"),
            "actorName": optional("actor_name"),
            "targetId": optional("target"),
            "action": row.get::<String,_>("action"),
            "createdAt": timestamp(row.get("seen")),
            "source": row.get::<String,_>("source"),
            "outcome": row.get::<String,_>("outcome"),
            "workspaceId": optional("wid"),
            "workspaceName": optional("workspace_name")
        }));
    }
    let start = f.from_at.map(veriq_clock::plain);
    let end = f.to_at.map(veriq_clock::plain);
    let exclusive = end
        .map(|t| {
            t.date()
                .saturating_add(TimeDelta::days((t.time() != time::Time::MIDNIGHT) as i64))
        })
        .unwrap_or(now.date() + TimeDelta::days(1))
        .min(now.date() + TimeDelta::days(1));
    let first = start
        .map(|t| t.date())
        .unwrap_or(exclusive - TimeDelta::days(30))
        .max(exclusive - TimeDelta::days(30));
    let daily = if first >= exclusive {
        vec![]
    } else {
        series(
            &view,
            db,
            "daily",
            Some(midnight(first)),
            Some(midnight(exclusive)),
        )
        .await?
    };
    let mut data = json!({
        "items": items,
        "total": total,
        "page": page,
        "size": size,
        "totalPages": (total+size-1)/size,
        "daily": daily
    });
    if let Some(period) = f.period.as_deref() {
        let unit = match period {
            "24H" => "hour",
            "7D" | "30D" => "day",
            _ => "month",
        };
        let fill = period != "ALL";
        let points = series(
            &view,
            db,
            unit,
            start.filter(|_| fill),
            end.filter(|_| fill),
        )
        .await?;
        data["trend"] = json!({"unit":unit,"points":points});
    }
    Ok(response(data))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn choice_fields_reject_conflicts_and_never_drop_invalid_terms() {
        let values = Some(OUTCOMES.join(","));
        let single = Some("pending".to_string());
        assert_eq!(choices(&None, &values, OUTCOMES).unwrap(), OUTCOMES);
        assert!(choices(&single, &values, OUTCOMES).is_err());
        assert!(choices(&values, &None, OUTCOMES).is_err());
        for item in ["", "success,", ",failure", "pending, invalid", "UNKNOWN"] {
            assert!(choices(&None, &Some(item.into()), OUTCOMES).is_err());
        }
        let repeated = Some(vec!["pending"; 100].join(","));
        assert_eq!(choices(&None, &repeated, OUTCOMES).unwrap().len(), 100);
        let excess = Some(vec!["success"; 101].join(","));
        assert!(choices(&None, &excess, OUTCOMES).is_err());
        assert!(choices(&Some(Uuid::new_v4().to_string()), &None, &[]).is_ok());
        assert!(choices(&Some("employee".into()), &None, &[]).is_err());
    }

    #[test]
    fn relative_periods_apply_once_and_preserve_leap_day_boundaries() {
        let now = Date::from_calendar_date(2024, time::Month::February, 29)
            .unwrap()
            .with_hms(12, 30, 15)
            .unwrap();
        for (period, days) in [("24H", 1), ("7D", 7), ("30D", 30), ("12M", 366)] {
            let mut query = Filters {
                period: Some(period.into()),
                ..Default::default()
            };
            window(&mut query, now).unwrap();
            assert_eq!(
                query.from_at,
                Some((now - TimeDelta::days(days)).assume_utc())
            );
            assert_eq!(query.to_at, Some(now.assume_utc()));
        }
    }

    #[test]
    fn ambiguous_and_inverted_audit_windows_fail_closed() {
        let now = OffsetDateTime::UNIX_EPOCH;
        for mut query in [
            Filters {
                from: Some(now.date()),
                from_at: Some(now),
                ..Default::default()
            },
            Filters {
                to: Some(now.date()),
                to_at: Some(now),
                ..Default::default()
            },
            Filters {
                from_at: Some(now),
                to_at: Some(now),
                ..Default::default()
            },
            Filters {
                period: Some("1Y".into()),
                ..Default::default()
            },
            Filters {
                period: Some("24H".into()),
                from_at: Some(now - TimeDelta::hours(25)),
                ..Default::default()
            },
        ] {
            assert!(window(&mut query, veriq_clock::plain(now)).is_err());
        }
    }
}
