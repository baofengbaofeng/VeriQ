//! Configuration and charge records shared by all API replicas.
use super::*;
use auth::Access;
use collection::{envelope, order, pagination, selection};
pub(super) mod assistant;
mod calls;
pub(super) use calls::expire_due;
mod context;
pub(crate) use context::sanitize;
mod history;
mod review;
pub(crate) mod transport;

const KEY: Fault = Fault(422, "AI_KEY_REQUIRED");
const HELD: Fault = Fault(409, "AI_BUDGET_HELD");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Write {
    name: String,
    adapter: String,
    #[serde(rename = "baseURL")]
    base: String,
    model: String,
    enabled: bool,
    #[serde(default, deserialize_with = "required_when_present")]
    supports_images: Option<bool>,
    monthly_budget_usd: f64,
    input_usd_per_million: f64,
    output_usd_per_million: f64,
    max_output_tokens: i64,
    max_request_usd: f64,
    #[serde(default, deserialize_with = "required_when_present")]
    api_key: Option<String>,
}
// The settings JSON is also read by the provider directory. Handle credentials separately so a settings
// projection can never expose the submitted key.
impl Write {
    /// Validate the provider's editable limits and normalize its public configuration. Older clients may
    /// omit image support. Preserve the existing capability in that case and default new providers to
    /// text only.
    fn settings(&self, old: &Value) -> Result<Value> {
        let text = |s: &str| {
            !s.trim().is_empty() && s.chars().count() <= 160 && !s.chars().any(char::is_control)
        };
        checked(
            text(&self.name)
                && text(&self.model)
                && matches!(self.adapter.as_str(), "ANTHROPIC" | "OPENAI_COMPATIBLE")
                && (1..=2048).contains(&self.base.len())
                && (0.0..=10000.0).contains(&self.monthly_budget_usd)
                && (0.0..=1000.0).contains(&self.input_usd_per_million)
                && (0.0..=1000.0).contains(&self.output_usd_per_million)
                && (32..=128000).contains(&self.max_output_tokens)
                && (0.0..=5.0).contains(&self.max_request_usd)
                && self.api_key.as_deref().is_none_or(|v| {
                    (1..=4096).contains(&v.len()) && v.bytes().all(|b| b.is_ascii_graphic())
                }),
            INVALID,
        )?;
        Ok(
            json!({"name":self.name.trim(),"adapter":self.adapter,"model":self.model.trim(),"baseURL":self.base,
            "supportsImages":self.supports_images.or_else(||old["supportsImages"].as_bool()).unwrap_or(false),
            "monthlyBudgetUsd":self.monthly_budget_usd,"inputUsdPerMillion":self.input_usd_per_million,
            "outputUsdPerMillion": self.output_usd_per_million,
                           "maxRequestUsd": self.max_request_usd,
                           "maxOutputTokens": self.max_output_tokens
                       }),
        )
    }
}

/// Convert user-configured dollar limits to the integer unit used by reservations. Nearest-unit rounding
/// here applies to the limit. Per-call charges use their own upward rounding rule.
fn micros(v: &Value) -> Result<i64> {
    Ok((v.as_f64().ok_or(BUSY)? * 1_000_000.).round() as i64)
}
fn usd(n: i64) -> f64 {
    n as f64 / 1_000_000.
}
/// Aggregate one provider's commitments for the SQL server's current UTC month. A request contributes
/// either its estimated cost or the full outstanding hold, including after an ambiguous transport
/// failure.
struct Budget {
    month: String,
    used: i64,
    held: i64,
}
impl Budget {
    /// Return a signed balance so a proposed budget reduction can be rejected when it would strand
    /// existing commitments. Only the public projection clamps negative balances to zero.
    fn available(&self, cfg: &Value) -> Result<i64> {
        Ok(micros(&cfg["monthlyBudgetUsd"])? - self.used - self.held)
    }
    fn dto(&self, cfg: &Value) -> Result<Value> {
        Ok(json!({
            "month": self.month,
            "estimatedUsedUsd": usd(self.used),
            "heldUsd": usd(self.held),
            "availableUsd": usd(self.available(cfg)?.max(0)),
            "pricingBasis": "CONFIGURED_ESTIMATE"
        }))
    }
}
/// Combine direct generations and conversation turns in one statement so they see the same month
/// boundary. Callers admitting new work must serialize reservations on the provider row. This aggregate
/// alone cannot exclude a concurrent spender.
async fn budget(db: &mut Db, w: i64, p: i64) -> Result<Budget> {
    // Equal charges on different requests are independent obligations. UNION ALL preserves their
    // multiplicity, and a known zero cost excludes its original hold from the outstanding sum.
    let row=query("SELECT DATE_FORMAT(UTC_TIMESTAMP(6),'%Y-%m') month_key,CAST(COALESCE(SUM(cost_micros),0) AS \
            SIGNED) used_amount,CAST(COALESCE(SUM(IF(cost_micros IS NULL,reserved_micros,0)),0) AS SIGNED) \
            held_amount FROM (
 SELECT cost_micros,reserved_micros FROM veriq_workspace_generations WHERE workspace_id=? AND provider_id=? AND \
            budget_month=DATE_FORMAT(UTC_TIMESTAMP(6),'%Y-%m')
 UNION ALL SELECT cost_micros,reserved_micros FROM veriq_assistant_turns WHERE workspace_id=? AND provider_id=? \
            AND budget_month=DATE_FORMAT(UTC_TIMESTAMP(6),'%Y-%m')
 ) ledger").bind(w).bind(p)
 .bind(w).bind(p).fetch_one(db).await?;
    Ok(Budget {
        month: row.try_get("month_key")?,
        used: row.get("used_amount"),
        held: row.get("held_amount"),
    })
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Filter {
    page: Option<i64>,
    size: Option<i64>,
    sort: String,
    q: String,
    enabled: Option<bool>,
    adapter: String,
}

/// Filter the bounded provider set before slicing pages. The SQL limit mirrors the creation cap. Raising
/// one without the other would make later providers disappear from both totals and direct lookups.
async fn directory(db: &mut Db, w: i64, raw: &str, pid: Option<&str>) -> Result<Value> {
    let f: Filter = serde_urlencoded::from_str(raw).map_err(|_| INVALID)?;
    let (p, n) = pagination(f.page, f.size, &f.q)?;
    selection(&f.adapter, &["OPENAI_COMPATIBLE", "ANTHROPIC"])?;
    let sort = order(
        &f.sort,
        &[("createdAt", "created_at"), ("enabled", "enabled")],
        "id DESC",
    )?;
    let rows = query(&format!(
        "SELECT id,public_id,settings,revision,enabled FROM veriq_workspace_providers WHERE \
            workspace_id=? AND deleted=0 ORDER BY {sort} LIMIT 20"
    ))
    .bind(w)
    .fetch_all(&mut *db)
    .await?;
    let mut items = vec![];
    let mut total = 0;
    let q = f.q.trim().to_lowercase();
    for row in rows {
        let id: String = row.get("public_id");
        let enabled = row.get::<i8, _>("enabled") != 0;
        let mut s: Value = row.try_get("settings")?;
        if pid.is_some_and(|k| k != id)
            || f.enabled.is_some_and(|v| enabled != v)
            || (!f.adapter.is_empty() && !f.adapter.split(',').any(|v| s["adapter"] == v))
            || !["name", "baseURL", "model"].iter().any(|k| {
                s[*k]
                    .as_str()
                    .unwrap_or_default()
                    .to_lowercase()
                    .contains(&q)
            })
        {
            continue;
        }
        total += 1;
        if total <= (p - 1) * n || total > p * n {
            continue;
        }
        s["budget"] = budget(db, w, row.get("id")).await?.dto(&s)?;
        s["id"] = json!(id);
        s["keyConfigured"] = json!(true);
        s["enabled"] = json!(enabled);
        s["revision"] = json!(row.get::<i64, _>("revision"));
        if pid.is_some() {
            return Ok(s);
        }
        items.push(s)
    }
    checked(pid.is_none(), MISSING)?;
    Ok(envelope(items, p, n, total))
}

/// Resolve the actor again on the supplied connection. A session change must not substitute a different
/// member with equivalent permissions while an earlier request is being processed.
async fn verify(db: &mut Db, r: &Request<'_>, a: &Access, wid: &str, manage: bool) -> Result<()> {
    let uid = auth::actor(db, r).await?;
    let now = auth::access(db, uid, wid).await?;
    checked(
        uid == a.uid && now.w == a.w && if manage { now.workspace } else { now.edit },
        FORBIDDEN,
    )
}
/// Apply a provider edit under its row lock. Revision changes invalidate work prepared against the old
/// settings, even when the only visible change is an enable or disable action.
async fn write(db: &mut Db, r: &Request<'_>, a: &Access, pid: Option<&str>) -> Result<Response> {
    let key = pid.map(str::to_owned).unwrap_or_else(id);
    let (w, u) = (a.w, a.uid);
    let row = if pid.is_some() {
        Some(query("SELECT id,settings FROM veriq_workspace_providers WHERE workspace_id=? AND public_id=? AND \
                deleted=0 FOR UPDATE").bind(w).bind(&key).fetch_one(&mut *db).await?)
    } else {
        None
    };
    if r.method == "DELETE" {
        checked(r.body.is_empty(), INVALID)?;
        query("UPDATE veriq_workspace_providers SET deleted=1,enabled=0,sealed_key=NULL,revision=revision+1,\
                updated_by=? WHERE workspace_id=? AND public_id=?").bind(u).bind(w).bind(&key).execute(&mut *db).await?;
        audit(db, w, &u.to_string(), "ai.provider_deleted", &key, r.rid).await?;
        return Ok(response(json!({})));
    }
    let req: Write = parse(r.body)?;
    let old: Value = row
        .as_ref()
        .map(|v| v.try_get("settings"))
        .transpose()?
        .unwrap_or_default();
    let cfg = req.settings(&old)?;
    // Enabled is stored outside the settings document. A pure disable must remain possible when an
    // existing endpoint no longer passes validation or has an outstanding call.
    let changed = req.api_key.is_some() || old != cfg;
    if changed || req.enabled {
        transport::endpoint(&req.base).map_err(|_| Fault(422, "AI_ENDPOINT_INVALID"))?;
    }
    // Bind new key material to the stable workspace and provider identities. Retaining a previous key
    // is safe only when the adapter and destination have both stayed the same.
    let sealed = req
        .api_key
        .as_deref()
        .map(|v| veriq_assets::seal_model_key(w, &key, v))
        .transpose()?;
    if let Some(row) = row {
        let p: i64 = row.get("id");
        checked(
            sealed.is_some()
                || (old["baseURL"] == cfg["baseURL"] && old["adapter"] == cfg["adapter"]),
            KEY,
        )?;
        checked(budget(db, w, p).await?.available(&cfg)? >= 0, HELD)?;
        // A new key or price schedule must wait for live calls from both submission paths. Clear
        // expired generation states first, leaving their unresolved costs in the budget.
        if changed {
            calls::expire(db, w, p).await?;
            checked(query("SELECT id FROM veriq_assistant_turns WHERE workspace_id=? AND provider_id=? AND \
                    state='RUNNING' AND deadline>UTC_TIMESTAMP(6) LIMIT 1")
                .bind(w)
                .bind(p)
                .fetch_optional(&mut *db).await?
                .is_none(),Fault(409,"AI_PROVIDER_BUSY"))?;
            checked(query("SELECT id FROM veriq_workspace_generations WHERE workspace_id=? AND provider_id=? \
                    AND state='RUNNING' LIMIT 1")
                .bind(w)
                .bind(p)
                .fetch_optional(&mut *db).await?
                .is_none(),Fault(409,"AI_PROVIDER_BUSY"))?;
        }
        query(
            "UPDATE veriq_workspace_providers SET revision=revision+1,enabled=?,settings=?,\
                sealed_key=COALESCE(?,sealed_key),updated_by=? WHERE workspace_id=? AND \
                id=?",
        )
        .bind(req.enabled)
        .bind(cfg)
        .bind(sealed)
        .bind(u)
        .bind(w)
        .bind(p)
        .execute(&mut *db)
        .await?;
    } else {
        let count: i64 = query_scalar(
            "SELECT COUNT(*) FROM veriq_workspace_providers WHERE workspace_id=? AND deleted=0",
        )
        .bind(w)
        .fetch_one(&mut *db)
        .await?;
        checked(count < 20, Fault(409, "AI_PROVIDER_LIMIT"))?;
        query("INSERT INTO veriq_workspace_providers(workspace_id,public_id,revision,enabled,settings,\
                sealed_key,created_by,updated_by) VALUES(?,?,1,?,?,?,?,?)")
            .bind(w)
            .bind(&key)
            .bind(req
                    .enabled)
            .bind(cfg)
            .bind(sealed
                    .ok_or(KEY)?)
            .bind(u)
            .bind(u)
            .execute(&mut *db).await?;
    }
    audit(db, w, &u.to_string(), "ai.provider_configured", &key, r.rid).await?;
    let dto = directory(db, w, "", Some(&key)).await?;
    Ok((
        if pid.is_none() {
            StatusCode::CREATED
        } else {
            StatusCode::OK
        },
        Json(dto),
    )
        .into_response())
}

/// Dispatch network operations before opening the short transaction used by directory and history
/// routes. The generation path owns its reservation and settlement transactions across the HTTP
/// boundary.
pub(super) async fn handle(
    r: &Request<'_>,
    a: &Access,
    wid: &str,
    head: &str,
    tail: &[&str],
) -> Result<Response> {
    checked(r.method == "GET" || r.query.is_empty(), INVALID)?;
    checked(r.body.len() <= 131072, INVALID)?;
    if let ("POST", "providers", [pid, "connection-tests"]) = (r.method, head, tail) {
        return calls::execute(r, a, wid, Some(pid), false).await;
    }
    if let ("POST", "context" | "generations", []) = (r.method, head, tail) {
        return calls::execute(r, a, wid, None, head == "context").await;
    }
    if let ("POST", "generations", [gid, action @ ("review" | "cancel")]) = (r.method, head, tail) {
        return review::change(r, a, wid, gid, action).await;
    }
    let mut tx = r.app.pool.begin().await?;
    let response = match (r.method, head, tail) {
        ("GET", "generations", _) => response(history::read(&mut tx, r, a, wid, tail).await?),
        ("GET", "providers", [] | [_]) => {
            checked(tail.is_empty() || r.query.is_empty(), INVALID)?;
            let uid = auth::actor(&mut tx, r).await?;
            checked(
                uid == a.uid && auth::access(&mut tx, uid, wid).await?.w == a.w,
                FORBIDDEN,
            )?;
            response(directory(&mut tx, a.w, r.query, tail.first().copied()).await?)
        }
        ("POST", "providers", []) | ("PUT" | "DELETE", "providers", [_]) => {
            checked(a.workspace, FORBIDDEN)?;
            query("SELECT id FROM veriq_workspaces WHERE id=? AND deleted=0 FOR UPDATE")
                .bind(a.w)
                .fetch_one(&mut *tx)
                .await?;
            verify(&mut tx, r, a, wid, true).await?;
            write(&mut tx, r, a, tail.first().copied()).await?
        }
        _ => return Err(MISSING),
    };
    tx.commit().await?;
    Ok(response)
}
