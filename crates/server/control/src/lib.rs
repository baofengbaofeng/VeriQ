//! Control-plane entry points. Each credential is resolved again on the connection doing the write.
mod account;
mod attachment_uploads;
mod audit_read;
mod auth;
mod client_audit;
mod collection;
mod component_preview;
mod configuration;
mod console_plans;
mod dashboard;
mod database;
mod defects;
mod device_access;
mod device_login;
mod documents;
mod employees;
mod environment_identity;
mod evidence;
mod invitations;
mod jobs;
mod library;
mod maintenance;
mod manual;
mod migrations;
mod notifications;
mod offline;
mod organization;
mod otlp;
mod plan_tokens;
mod policy;
mod pools;
mod preferences;
mod protocol;
mod providers;
#[cfg(feature = "s3")]
mod recovery;
mod step_files;
#[cfg(feature = "s3")]
pub use recovery::transfer_objects;
mod reports;
mod resources;
mod retention;
mod reviews;
mod routes;
mod run_query;
mod runtime;
mod service_accounts;
mod setup;
mod shutdown;
mod skills;
mod storage;
mod tables;
mod traffic;
mod uploads;
use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, Method, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::{any, get},
};
pub use database::database_pool;
pub use maintenance::{compiler, doctor, sweep, worker};
pub use migrations::migrate;
pub use retention::retire_evidence;
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
pub use setup::bootstrap;
use sha2::{Digest, Sha256};
use sqlx::{
    MySqlPool, Row,
    mysql::{MySqlPoolOptions, MySqlRow},
    query, query_scalar,
};
use sqlx_mysql::MySqlConnection;
use std::{path::PathBuf, sync::Arc, time::Duration};
use time::PlainDateTime;
use tracing::Instrument;
use uuid::Uuid;
type Db = MySqlConnection;
type Result<T> = std::result::Result<T, Fault>;
const ENGINE: &str = veriq_worker_contract::engine::LINUX_X64.id;
// All control-plane roles in one installation use the same editor inventory.
// Existing publications keep their exact engine, even if the default changes.
fn editor_engine() -> &'static str {
    static PIN: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    PIN.get_or_init(|| std::env::var("VERIQ_EDITOR_ENGINE").unwrap_or_else(|_| ENGINE.to_owned()))
}
// An enrollment and a publication are independently bound to one approved
// inventory. A caller cannot select its stop-proof scope in a claim.
fn platform(engine: &str) -> Option<(&'static str, &'static str, &'static str)> {
    use veriq_worker_contract::engine as inventory;
    let target = inventory::by_id(engine)?;
    let policy = if engine == ENGINE {
        "linux_subreaper"
    } else if [inventory::MACOS_ARM64.id, inventory::MACOS_X64.id].contains(&engine) {
        "macos_controlled"
    } else if engine == inventory::WINDOWS_X64.id {
        "windows_job"
    } else {
        return None;
    };
    Some((target.os, target.arch, policy))
}
fn digest(data: impl AsRef<[u8]>) -> Vec<u8> {
    Sha256::digest(data).to_vec()
}
fn id() -> String {
    Uuid::new_v4().to_string()
}
fn secret() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}
fn timestamp(t: PlainDateTime) -> String {
    t.format(time::macros::format_description!(
        "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:6]Z"
    ))
    .expect("DATETIME(6)")
}

/// Shift from the original boundary so February cannot cause drift in March.
fn shift_months(t: PlainDateTime, delta: i32) -> Result<PlainDateTime> {
    let index = t.year() * 12 + t.month() as i32 - 1 + delta;
    let year = index.div_euclid(12);
    let month = time::Month::try_from((index.rem_euclid(12) + 1) as u8).map_err(|_| INVALID)?;
    let date = time::Date::from_calendar_date(year, month, t.day().min(month.length(year)))
        .map_err(|_| INVALID)?;
    Ok(date.with_time(t.time()))
}
fn checked(b: bool, e: Fault) -> Result<()> {
    if b { Ok(()) } else { Err(e) }
}
fn required_when_present<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    source: D,
) -> std::result::Result<Option<T>, D::Error> {
    T::deserialize(source).map(Some)
}

fn parse<T: DeserializeOwned>(body: &[u8]) -> Result<T> {
    serde_json::from_slice(body).map_err(|_| INVALID)
}
fn response(v: Value) -> Response {
    Json(v).into_response()
}
async fn attachment_response(bytes: Vec<u8>) -> Result<Response> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let (bytes, checksum) = tokio::task::spawn_blocking(move || {
        let checksum = format!("sha-256=:{}:", STANDARD.encode(digest(&bytes)));
        (bytes, checksum)
    })
    .await
    .map_err(|_| BUSY)?;
    Ok((
        [
            ("content-type", "application/octet-stream"),
            ("content-disposition", "attachment"),
            ("cache-control", "private, no-store"),
            ("x-content-type-options", "nosniff"),
            ("content-digest", checksum.as_str()),
        ],
        bytes,
    )
        .into_response())
}
fn header<'a>(h: &'a HeaderMap, key: &str) -> Option<&'a str> {
    h.get(key)?.to_str().ok()
}
#[derive(Debug, Clone, Copy)]
struct Fault(u16, &'static str);
const INVALID: Fault = Fault(422, "INVALID_INPUT");
const FORBIDDEN: Fault = Fault(403, "FORBIDDEN");
const UNAUTH: Fault = Fault(401, "AUTHENTICATION_REQUIRED");
const CONFLICT: Fault = Fault(409, "STATE_CONFLICT");
const MISSING: Fault = Fault(404, "NOT_FOUND");
const BUSY: Fault = Fault(503, "UNAVAILABLE");
impl From<sqlx::Error> for Fault {
    fn from(e: sqlx::Error) -> Self {
        if matches!(e, sqlx::Error::RowNotFound) {
            return MISSING;
        }
        if e.as_database_error()
            .is_some_and(|d| d.is_unique_violation())
        {
            return CONFLICT;
        }
        tracing::error!(
            target: "veriq",
            tag="_com_mysql_failure",
            event="database.error",
            errno=e.as_database_error().and_then(|d|d.code()).as_deref().unwrap_or("driver")
        );
        BUSY
    }
}
impl From<veriq_assets::AssetError> for Fault {
    fn from(e: veriq_assets::AssetError) -> Self {
        Self(e.status, e.code)
    }
}
impl Fault {
    fn render(self, rid: &str) -> Response {
        (
            StatusCode::from_u16(self.0).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            Json(json!({
                "code": self.1,
                "message": self.1,
                "requestId": rid,
                "details": {},
                "retryAfterMs": if self.0==503{1000}else{0}
            })),
        )
            .into_response()
    }
}
#[derive(Clone)]
/// Process resources shared by request handlers and supervised jobs. Clones retain the same shutdown
/// state, configuration cache, hashing budget and primary database pool. Authorization stays local to
/// each request and transaction.
pub struct App {
    shutdown: shutdown::Shutdown,
    inbox_signals: notifications::Signals,
    exporter: Option<otlp::Export>,
    pools: Option<Arc<pools::Pools>>,
    pool: MySqlPool,
    store: storage::Store,
    origin: String,
    signing: Option<Arc<ring::signature::Ed25519KeyPair>>,
    settings: Arc<configuration::Cache>,
    hashers: Arc<tokio::sync::Semaphore>,
}
impl App {
    /// Validate the runtime inventory and construct the common storage and database handles. This step
    /// does not verify schema compatibility. Call the installation doctor before admitting work that
    /// depends on the current schema.
    pub async fn connect() -> anyhow::Result<Self> {
        #[cfg(unix)]
        tokio::task::spawn_blocking(evidence::attempts::reap).await?;
        anyhow::ensure!(
            platform(editor_engine()).is_some(),
            "Invalid editor runtime inventory"
        );
        let pool = database_pool().await?;
        let store = storage::Store::open().await?;
        let origin =
            std::env::var("VERIQ_ORIGIN").unwrap_or_else(|_| "http://127.0.0.1:3000".into());
        anyhow::ensure!(
            origin.starts_with("https://") || origin.starts_with("http://127.0.0.1:"),
            "invalid origin"
        );
        // Require an exact serialized origin. Path, user information and other URL components could
        // otherwise change links derived from this value or make origin comparisons inconsistent.
        let parsed = reqwest::Url::parse(&origin).map_err(|_| anyhow::anyhow!("invalid origin"))?;
        anyhow::ensure!(
            parsed.origin().ascii_serialization() == origin && origin.len() <= 768,
            "invalid origin"
        );
        Ok(Self {
            pools: None,
            shutdown: shutdown::Shutdown::default(),
            inbox_signals: Default::default(),
            exporter: None,
            signing: None,
            pool,
            store,
            settings: Default::default(),
            origin,
            hashers: Arc::new(tokio::sync::Semaphore::new(4)),
        })
    }
    /// Prepare the API role and bind the HTTP service. Liveness reports that the process is reachable.
    /// Readiness additionally requires a compatible installation, current settings and an open admission
    /// gate.
    /// Bounded subpools share the database configuration with the primary pool. They isolate runtime
    /// renewal traffic from bulk transfers and model work within this replica.
    pub async fn serve(mut self, addr: &str) -> anyhow::Result<()> {
        doctor(&self).await?;
        self.watch_settings("api").await?;
        self.signing = offline::key()?;
        let supervisor = self.clone();
        let stop = self.shutdown.clone();
        self.exporter = otlp::Export::configured(&stop)?;
        self.pools = Some(Arc::new(pools::Pools::new(
            &self.pool,
            pools::Limits::configured()?,
        )));
        let mut routes = Router::new()
            .route("/component-preview/data", get(component_preview::read))
            .route("/live", get(|| async { "ok" }))
            .route(
                "/ready",
                get(|State(app): State<App>| async move {
                    // A healthy store cannot establish that this specific replica
                    // can open the current settings. Keep the process reachable
                    // for recovery and stop requests while it is out of rotation.
                    if !app.stopping()
                        && doctor(&app).await.is_ok()
                        && app.settings_context().await.is_ok()
                        && !app.stopping()
                    {
                        StatusCode::OK
                    } else {
                        StatusCode::SERVICE_UNAVAILABLE
                    }
                }),
            )
            .route("/api/v1/{*path}", any(http))
            .route(
                "/api/v1/workspaces/{wid}/table-queries",
                axum::routing::post(tables::receive),
            )
            .route(
                "/api/v1/workspaces/{wid}/table-queries/{id}",
                get(http).put(tables::receive).delete(http),
            )
            .route(
                "/api/v1/workspaces/{wid}/table-queries/import-preview",
                axum::routing::post(tables::receive),
            )
            .route(
                "/api/v1/workspaces/{wid}/attachment-uploads/{uploadId}",
                axum::routing::put(attachment_uploads::receive),
            )
            .route(
                "/api/v1/workspaces/{wid}/test-defects",
                get(http).post(defects::upload),
            )
            .route(
                "/api/v1/workspaces/{wid}/agent/sessions/{sid}/turns",
                get(http).post(defects::upload),
            )
            .route(
                "/api/v1/workspaces/{wid}/agent/sessions/{sid}/turns/stream",
                axum::routing::post(defects::upload),
            )
            .route("/metrics", get(http))
            .layer(DefaultBodyLimit::max(32 * 1024 * 1024))
            .layer(axum::middleware::from_fn_with_state(
                self.clone(),
                |State(app): State<App>,
                 request: axum::extract::Request,
                 next: axum::middleware::Next| async move {
                    if app.stopping() {
                        return StatusCode::SERVICE_UNAVAILABLE.into_response();
                    }
                    next.run(request).await
                },
            ))
            .with_state(self);
        if let Ok(web) = std::env::var("VERIQ_WEB") {
            use tower_http::services::{ServeDir, ServeFile};
            routes = routes.fallback_service(
                ServeDir::new(&web)
                    .fallback(ServeFile::new(PathBuf::from(&web).join("index.html"))),
            );
        }
        supervisor
            .supervise(async move {
                axum::serve(tokio::net::TcpListener::bind(addr).await?, routes)
                    .with_graceful_shutdown(async move { stop.wait().await })
                    .await?;
                Ok(())
            })
            .await
    }
}
struct Request<'a> {
    employee: Option<veriq_identity::oauth::Employee>,
    app: &'a App,
    rid: &'a str,
    headers: &'a HeaderMap,
    body: &'a [u8],
    query: &'a str,
    method: &'a str,
}
impl Request<'_> {
    fn verifier(&self) -> Result<Arc<veriq_identity::oauth::Verifier>> {
        self.app
            .settings
            .verifier(self.app.origin.starts_with("http://127.0.0.1:"))
    }
    async fn verify_employee(&mut self) -> Result<()> {
        checked(
            self.headers.get_all("authorization").iter().count() <= 1,
            UNAUTH,
        )?;
        if let Some(jwt) = header(self.headers, "authorization")
            .and_then(|s| s.strip_prefix("Bearer "))
            .filter(|s| s.contains('.'))
        {
            self.employee = Some(self.verifier()?.verify(jwt).await?);
        }
        Ok(())
    }
    fn scope(&self) -> Option<&str> {
        self.employee.as_ref().map(|e| e.workspace())
    }
    fn check_operation(&self, parts: &[&str]) -> Result<()> {
        let Some(employee) = &self.employee else {
            return Ok(());
        };
        match parts {
            ["workspaces", wid, ..] => checked(employee.workspace() == *wid, FORBIDDEN)?,
            ["audit", "desktop-events"]
            | ["me" | "logout" | "workspaces" | "events"]
            | ["reports" | "account", ..] => {}
            _ => return Err(FORBIDDEN),
        }
        let key = routes::permission_key(self.method, parts).ok_or(FORBIDDEN)?;
        checked(employee.permits(key), FORBIDDEN)
    }
    async fn recheck(&self) -> Result<()> {
        if let Some(employee) = &self.employee {
            let jwt = header(self.headers, "authorization")
                .and_then(|s| s.strip_prefix("Bearer "))
                .ok_or(UNAUTH)?;
            let verified = self.verifier()?.verify(jwt).await?;
            checked(employee.session_key() == verified.session_key(), UNAUTH)?;
        }
        Ok(())
    }
    fn bearer(&self) -> Result<&str> {
        if let Some(employee) = &self.employee {
            return Ok(employee.session_key());
        }

        header(self.headers, "authorization")
            .and_then(|v| v.strip_prefix("Bearer "))
            .filter(|v| v.len() == 64)
            .ok_or(UNAUTH)
    }
    fn page(&self) -> Result<(i64, i64)> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Page {
            page: Option<i64>,
            size: Option<i64>,
        }
        let p: Page = serde_urlencoded::from_str(self.query).map_err(|_| INVALID)?;
        let (page, size) = (p.page.unwrap_or(1), p.size.unwrap_or(25));
        checked(
            (1..=10000000).contains(&page) && (1..=100).contains(&size),
            INVALID,
        )?;
        Ok((page, size))
    }
}
async fn http(
    State(mut app): State<App>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let rid = id();
    let ctx = veriq_telemetry::TraceContext::inbound(
        header(&headers, "x-trace-id"),
        header(&headers, "x-cspanid"),
        rid.clone(),
    );
    let start = std::time::Instant::now();
    async{
 let parts:Vec<_>=uri.path().trim_start_matches("/api/v1/").split('/').collect();
 if let Some(pools)=&app.pools {app.pool=pools.select(&parts).clone();}
 let label=routes::route_label(&parts);
 tracing::info!(target:"veriq",tag="_com_request_in",event="request.started",uri=label,method=method.as_str());
 let req=Request{employee:None,app:&app,rid:&rid,headers:&headers,body:&body,query:uri
     .query()
     .unwrap_or_default(),method:method
     .as_str()};
 let result=if matches!(parts.as_slice(),["admin","config"]|["login"]|["logout"]|["setup"]) && !headers
     .contains_key("authorization"){
    dispatch(req,&parts).await
 }else{
    match app.settings_context().await{
        Ok(ctx)=>ctx.run(dispatch(req,&parts)).await,
        Err(_) if matches!(parts.as_slice(),
            ["runtime","attempts",_,"heartbeat"|"events"|"stop"|"complete"|"reconcile"] |
            ["runtime","offline"|"logout"] |
            ["workspaces",_,"attempts"|"runs",_,"cancel"] |
            ["workspaces",_,"ai","generations",_,"cancel"]
        ) => app.recovery_context().run(dispatch(req,&parts)).await,
        Err(e)=>Err(e),
    }
 };
 let mut res=result.unwrap_or_else(|e| e.render(&rid));
 let h=res.headers_mut();
 h.insert("x-request-id",rid.parse().unwrap());
 h.insert("x-cspanid",ctx.span_id().parse().unwrap());
 h.insert("x-trace-id",ctx.trace_id().parse().unwrap());
 h.insert("cache-control","no-store".parse().unwrap());
 if parts==["runtime","claims"] {traffic::claim(res.status().as_u16(),start.elapsed());}
 if let Some(exporter)=&app.exporter { exporter.record(&ctx,label,res.status().as_u16(),start.elapsed()); }
 tracing::info!(
     target: "veriq",
     tag="_com_request_out",
     event="request.finished",
     uri=label,
     errno=res.status().as_u16(),
     proc_time=start.elapsed().as_secs_f64()
 );
 res
 }.instrument(ctx.span()).await
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Empty {}
async fn dispatch(mut req: Request<'_>, p: &[&str]) -> Result<Response> {
    let r = &req;
    checked(
        r.body.len() <= 16 * 1024 * 1024
            || (matches!(p, ["workspaces", _, "table-queries", ..])
                && r.body.len() <= tables::LIMIT)
            || r.method == "PUT"
            || (matches!(
                p,
                ["workspaces", _, "test-defects"]
                    | ["workspaces", _, "agent", "sessions", _, "turns", ..]
            ) && r.method == "POST"
                && r.body.len() <= defects::LIMIT),
        INVALID,
    )?;
    if let Some(o) = header(r.headers, "origin") {
        checked(o == r.app.origin, FORBIDDEN)?;
    }
    if !matches!(p, ["runtime" | "uploads", ..]) {
        req.verify_employee().await?;
        req.check_operation(p)?;
    }
    let r = &req;
    match (r.method, p) {
        ("GET", ["auth", "oauth", "config"]) => Ok(response(
            r.verifier()
                .map_err(|_| Fault(404, "OAUTH_NOT_CONFIGURED"))?
                .public(),
        )),
        ("GET", ["setup"]) => setup::status(r).await,
        ("POST", ["setup"]) => setup::install(r).await,
        ("POST", ["identity", action @ ("accept-invite" | "reset-password")]) => {
            let _permit = r
                .app
                .hashers
                .try_acquire()
                .map_err(|_| Fault(429, "IDENTITY_BUSY"))?;
            Ok(response(
                veriq_identity::redeem(&r.app.pool, action, parse(r.body)?).await?,
            ))
        }
        ("POST", ["auth", "invitations", "accept"]) => invitations::accept(r).await,
        (_, ["workspaces", wid, "invitations", rest @ ..]) => {
            invitations::handle(r, wid, rest).await
        }
        ("POST", ["auth", "password-reset"]) => employees::request_reset(r).await,
        (_, ["admin", "config"]) => configuration::handle(r).await,
        (_, ["admin", "users", rest @ ..]) => employees::handle(r, rest).await,
        ("POST", ["auth", "password-reset", "confirm"]) => employees::confirm(r).await,
        ("POST", ["login"]) => auth::login(r).await,
        ("POST", ["desktop", "exchange"]) => auth::exchange(r).await,
        ("PUT", ["workspaces", wid, "attachment-uploads", id]) => {
            attachment_uploads::put(r, wid, id).await
        }
        (_, ["uploads", aid, hash]) => {
            uploads::dispatch(r, uploads::Target::Attempt(aid), hash).await
        }
        (_, ["uploads", "offline", receipt, hash]) => {
            uploads::dispatch(r, uploads::Target::Offline(receipt), hash).await
        }
        (
            "GET",
            [
                "workspaces",
                wid,
                "offline-packages",
                package,
                "artifacts",
                hash,
            ],
        ) => offline::download(r, wid, package, hash).await,
        ("POST", ["runtime", "enrollments", "service"]) => service_accounts::enroll(r).await,
        ("POST", ["runtime", "enrollments", tail @ ..]) => device_login::handle(r, tail).await,
        ("GET", ["runtime", "self"]) | ("POST", ["runtime", "logout"]) => {
            runtime::identity(r).await
        }
        (_, ["runtime", rest @ ..]) => runtime::dispatch(r, rest).await,
        ("GET", ["workspaces", wid, "attempts", aid, "artifacts", artifact]) => {
            storage::workspace_file(r, wid, aid, artifact).await
        }
        ("GET", ["reports", attempt, "artifacts", hash]) => {
            storage::download(r, attempt, hash).await
        }
        ("POST", ["notifications", "stream"]) => notifications::stream(r).await,
        ("POST", ["workspaces", wid, "runs", rid, "events", "stream"]) => {
            reports::stream(r, wid, rid).await
        }
        ("GET", ["events"]) => jobs::stream(r).await,
        _ => auth::authorized(r, p).await,
    }
}
async fn audit(db: &mut Db, w: i64, actor: &str, op: &str, target: &str, rid: &str) -> Result<()> {
    veriq_audit::record(db, w, actor, op, target, veriq_audit::Keys::Request(rid)).await?;
    Ok(())
}

impl From<veriq_identity::IdentityError> for Fault {
    fn from(e: veriq_identity::IdentityError) -> Self {
        Self(e.status, e.code)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn round_trip_claim_and_fail_closed() {
        let mut example: Value =
            serde_json::from_str(include_str!("../../../../contracts/fixtures/v1/claim.json"))
                .unwrap();
        let req: protocol::Claim = serde_json::from_value(example.clone()).unwrap();
        assert_eq!(serde_json::to_value(req).unwrap(), example);
        example["capabilities"]["extra"] = json!(true);
        assert!(serde_json::from_value::<protocol::Claim>(example).is_err());
    }
}

#[cfg(test)]
mod permission_tests {
    use super::routes::{permission_key, route_label};
    #[test]
    fn employee_keys_preserve_action_and_method_without_logging_ids() {
        let mut path = ["workspaces", "opaque", "plans", "create"];
        assert_eq!(
            permission_key("POST", &path),
            Some("POST /api/v1/workspaces/{id}/plans/create")
        );
        assert_eq!(permission_key("GET", &path), None);
        assert_eq!(route_label(&path), "/api/v1/workspaces/{id}/plans/{action}");
        path[3] = "unknown-action";
        assert!(permission_key("POST", &path).is_none());
        assert!(!route_label(&path).contains("unknown-action"));
        let stream = ["workspaces", "opaque", "runs", "opaque", "events", "stream"];
        assert_eq!(
            permission_key("POST", &stream),
            Some("POST /api/v1/workspaces/{id}/runs/{id}/events/stream")
        );
    }
}
