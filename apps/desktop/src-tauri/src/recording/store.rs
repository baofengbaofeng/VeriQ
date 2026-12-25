//! One private database per installation. Never attach the Agent's control database.
use super::*;
use sqlx::{
    Connection, Sqlite, SqliteConnection, SqlitePool,
    pool::PoolConnection,
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions, SqliteSynchronous},
};

const SCHEMA: &str =
    include_str!("../../../../../database/sqlite/recording/migrations/0001_initial/up.sql");
const IO: &str = "DRAFT_STORAGE_UNAVAILABLE";
const INVALID: &str = "INVALID_RECORDING_DRAFT";

fn check_file(path: &Path) -> Result<()> {
    let meta = path.symlink_metadata().map_err(|_| DENIED)?;
    if !meta.is_file() {
        return Err(DENIED);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() != 1
            || meta.mode() & 0o077 != 0
            || meta.uid() != rustix::process::geteuid().as_raw()
        {
            return Err(DENIED);
        }
    }
    #[cfg(windows)]
    veriq_platform_native::private_path(path, false).map_err(|_| DENIED)?;
    Ok(())
}

fn prepare(root: &Path) -> Result<PathBuf> {
    let dir = drafts(root)?;
    let path = dir.join("editor.sqlite");
    match private_file(&path) {
        Ok(file) => file.sync_all().map_err(|_| IO)?,
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(_) => return Err(IO),
    }
    check_file(&path)?;
    for name in [
        "editor.sqlite-journal",
        "editor.sqlite-wal",
        "editor.sqlite-shm",
    ] {
        let side = dir.join(name);
        match side.symlink_metadata() {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            _ => check_file(&side)?,
        }
    }
    Ok(path)
}

// Each owner session is serialized by the host. A larger SQLite pool
// would only add contention to BEGIN IMMEDIATE and retain extra file handles.
#[derive(Default)]
pub(super) struct Store {
    db: tokio::sync::OnceCell<(FileIdentity, SqlitePool)>,
}

#[cfg(unix)]
type FileIdentity = (PathBuf, u64, u64);
#[cfg(windows)]
type FileIdentity = (PathBuf, std::time::SystemTime);

fn identity(path: PathBuf) -> Result<FileIdentity> {
    let meta = path.symlink_metadata().map_err(|_| IO)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok((path, meta.dev(), meta.ino()))
    }
    #[cfg(windows)]
    {
        Ok((path, meta.created().map_err(|_| IO)?))
    }
}

impl Store {
    async fn open(&self, root: &Path) -> Result<PoolConnection<Sqlite>> {
        let root = root.to_owned();
        // Repeat directory, file, sidecar and ownership checks even on pool hits.
        let id = tokio::task::spawn_blocking(move || identity(prepare(&root)?))
            .await
            .map_err(|_| IO)??;
        let (original, db) = self
            .db
            .get_or_init(|| async {
                let path = id.0.clone();
                let opts = SqliteConnectOptions::new()
                    .filename(path)
                    .journal_mode(SqliteJournalMode::Delete)
                    .synchronous(SqliteSynchronous::Full)
                    .pragma("trusted_schema", "OFF")
                    .pragma("temp_store", "MEMORY")
                    .busy_timeout(Duration::from_millis(1250));
                (
                    id.clone(),
                    SqlitePoolOptions::new()
                        .max_connections(1)
                        .acquire_timeout(Duration::from_secs(2))
                        .idle_timeout(Duration::from_secs(60))
                        .max_lifetime(Duration::from_secs(900))
                        .connect_lazy_with(opts),
                )
            })
            .await;
        if *original != id {
            return Err(DENIED);
        }
        db.acquire().await.map_err(|_| IO)
    }
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
enum Action {
    Get {
        id: String,
    },
    Put {
        draft: Value,
        #[serde(rename = "expectedRevision")]
        expected: i64,
    },
    Page {
        query: Query,
    },
    Import {
        draft: Value,
    },
    LegacyHandled {
        id: String,
    },
    LegacyIssue {
        id: String,
    },
    Migration {},
    Complete {
        version: u32,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Query {
    #[serde(default = "first")]
    page: u32,
    #[serde(default = "size")]
    size: u32,
    #[serde(default)]
    q: String,
}
fn first() -> u32 {
    1
}
fn size() -> u32 {
    25
}

fn id_valid(id: &str) -> bool {
    Uuid::parse_str(id).is_ok_and(|u| u.to_string() == id)
}

fn validate(draft: &Value) -> Result<(&str, &str)> {
    let obj = draft.as_object().ok_or(INVALID)?;
    let id = draft["id"]
        .as_str()
        .filter(|id| id_valid(id))
        .ok_or(INVALID)?;
    let text = [
        "title",
        "roleKey",
        "environmentVersionId",
        "catalogVersionId",
        "datasetVersionId",
    ];
    let lists = [
        "dataRowKeys",
        "annotations",
        "proposals",
        "prepare",
        "steps",
        "SUCCESS",
        "FAILURE",
        "CANCELLED",
    ];
    if !matches!(draft["kind"].as_str(), Some("READ" | "WRITE"))
        || text.iter().any(|s| !draft[*s].is_string())
        || lists.iter().any(|s| !draft[*s].is_array())
        || !draft["datasetBindings"]
            .as_object()
            .is_some_and(|m| m.values().all(Value::is_string))
        || !draft["dataRowKeys"]
            .as_array()
            .is_some_and(|v| v.iter().all(Value::is_string))
        || lists[3..].iter().any(|s| {
            draft[*s]
                .as_array()
                .is_none_or(|rows| rows.iter().any(|row| !row["step"]["action"].is_string()))
        })
    {
        return Err(INVALID);
    }
    for (key, v) in obj {
        let k = key.as_str();
        if text.contains(&k) || lists.contains(&k) {
            continue;
        }
        let ok = match k {
            "id" | "kind" | "datasetBindings" => true,
            "fixtureVersionId"
            | "fixtureInput"
            | "initialVariables"
            | "persistenceCheckpointStepId"
            | "catalogClientId"
            | "suiteClientId"
            | "runtimeId"
            | "planVariables" => v.is_string(),
            "maxCaseRetries" => v.as_i64().is_some(),
            "browser" => matches!(v.as_str(), Some("chromium" | "firefox" | "webkit")),
            "overlapPolicy" => matches!(v.as_str(), Some("QUEUE" | "SKIP" | "REJECT")),
            "existing" | "pendingCaseCreate" | "catalogDraft" | "suiteDraft"
            | "casePublication" | "suitePublication" | "pendingTrial" | "plan" | "run" => {
                v.is_object()
            }
            _ => false,
        };
        if !ok {
            return Err(INVALID);
        }
    }
    Ok((id, draft["title"].as_str().ok_or(INVALID)?))
}

async fn save(
    db: &mut SqliteConnection,
    owner: &str,
    actor: &str,
    draft: Value,
    expected: Option<i64>,
) -> Result<Value> {
    let (id, title) = validate(&draft)?;
    let current: Option<i64> = sqlx::query_scalar(
        "SELECT revision FROM veriq_recording_drafts WHERE owner_key=? AND business_id=? AND deleted=0",
    )
    .bind(owner)
    .bind(id)
    .fetch_optional(&mut *db)
    .await
    .map_err(|_| IO)?;
    if current.is_some() && expected.is_none() {
        return Ok(Value::Null);
    }
    if expected.is_some_and(|n| n != current.unwrap_or(0)) {
        return Err("DRAFT_CONFLICT");
    }
    let revision = current.unwrap_or(0) + 1;
    let result=if let Some(old)=current {
        sqlx::query("UPDATE veriq_recording_drafts SET title=?,title_search=?,body=?,revision=?,updated_by=?,updated_at=CURRENT_TIMESTAMP
            WHERE owner_key=? AND business_id=? AND deleted=0 AND revision=?")
            .bind(title).bind(title.to_lowercase()).bind(draft.to_string()).bind(revision).bind(actor)
            .bind(owner).bind(id).bind(old).execute(db).await
    }else{
        sqlx::query("INSERT INTO veriq_recording_drafts(owner_key,business_id,title,title_search,body,revision,created_by,updated_by)
            VALUES(?,?,?,?,?,?,?,?)")
            .bind(owner).bind(id).bind(title).bind(title.to_lowercase()).bind(draft.to_string()).bind(revision)
            .bind(actor).bind(actor).execute(db).await
    }.map_err(|_|IO)?;
    if result.rows_affected() != 1 {
        return Err("DRAFT_CONFLICT");
    }
    Ok(json!({"revision":revision}))
}

async fn directory(db: &mut SqliteConnection, owner: &str, query: Query) -> Result<Value> {
    let Query { page, size, q } = query;
    if !(1..=1_000_000).contains(&page) || !(1..=100).contains(&size) || q.len() > 512 {
        return Err(DENIED);
    }
    let q = q.trim().to_lowercase();
    let filter = " FROM veriq_recording_drafts WHERE owner_key=? AND deleted=0 AND (instr(title_search,?)>0 OR instr(business_id,?)>0)";
    let total: i64 = sqlx::query_scalar(&format!("SELECT count(*){filter}"))
        .bind(owner)
        .bind(&q)
        .bind(&q)
        .fetch_one(&mut *db)
        .await
        .map_err(|_| IO)?;
    let rows: Vec<(String, String)> = sqlx::query_as(&format!(
        "SELECT business_id,title{filter} ORDER BY title,business_id LIMIT ? OFFSET ?"
    ))
    .bind(owner)
    .bind(&q)
    .bind(&q)
    .bind(size)
    .bind((page - 1) * size)
    .fetch_all(db)
    .await
    .map_err(|_| IO)?;
    let items: Vec<_> = rows
        .into_iter()
        .map(|(id, label)| json!({"id":id,"label":label}))
        .collect();
    Ok(
        json!({"page":page,"size":size,"total":total,"totalPages":(total as u64).div_ceil(size as u64),"items":items}),
    )
}

pub(super) async fn execute(
    store: &Store,
    root: &Path,
    owner: &str,
    actor: &str,
    request: Value,
) -> Result<Value> {
    let action: Action = serde_json::from_value(request).map_err(|_| DENIED)?;
    let mut conn = store.open(root).await?;
    let mut tx = conn.begin_with("BEGIN IMMEDIATE").await.map_err(|_| IO)?;
    let db = &mut *tx;
    let version: i64 = sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(&mut *db)
        .await
        .map_err(|_| IO)?;
    match version {
        0 => {
            let count: i64 = sqlx::query_scalar("SELECT count(*) FROM sqlite_schema")
                .fetch_one(&mut *db)
                .await
                .map_err(|_| IO)?;
            if count != 0 {
                return Err(IO);
            }
            sqlx::Executor::execute(&mut *db, SCHEMA)
                .await
                .map_err(|_| IO)?;
        }
        1 | 2 => {}
        _ => return Err(IO),
    }
    if version < 2 {
        sqlx::Executor::execute(
            &mut *db,
            include_str!(
                "../../../../../database/sqlite/recording/migrations/0002_table_prefix/up.sql"
            ),
        )
        .await
        .map_err(|_| IO)?;
    }
    let response = match action {
        Action::Get { id } if id_valid(&id) => {
            let (body, revision): (String, i64) = sqlx::query_as(
                "SELECT body,revision FROM veriq_recording_drafts
                WHERE owner_key=? AND business_id=? AND deleted=0",
            )
            .bind(owner)
            .bind(&id)
            .fetch_optional(&mut *db)
            .await
            .map_err(|_| IO)?
            .ok_or("DRAFT_NOT_FOUND")?;
            let draft: Value = serde_json::from_str(&body).map_err(|_| INVALID)?;
            if validate(&draft)?.0 != id {
                return Err(INVALID);
            }
            json!({"draft":draft,"revision":revision})
        }
        Action::Put { draft, expected } => save(db, owner, actor, draft, Some(expected)).await?,
        Action::Page { query } => directory(db, owner, query).await?,
        Action::Import { draft } => save(db, owner, actor, draft, None).await?,
        Action::LegacyHandled { id } if id_valid(&id) => {
            let handled:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM veriq_recording_drafts WHERE owner_key=? AND business_id=?
                UNION ALL SELECT 1 FROM veriq_recording_migration_issues WHERE owner_key=? AND business_id=?)")
                .bind(owner).bind(&id).bind(owner).bind(&id).fetch_one(&mut *db).await.map_err(|_|IO)?;
            json!(handled)
        }
        Action::LegacyIssue { id } if id_valid(&id) => {
            sqlx::query("INSERT INTO veriq_recording_migration_issues(owner_key,business_id,created_by,updated_by)
                VALUES(?,?,?,?) ON CONFLICT(owner_key,business_id) DO NOTHING")
                .bind(owner).bind(id).bind(actor).bind(actor).execute(&mut *db).await.map_err(|_|IO)?;
            Value::Null
        }
        Action::Migration {} | Action::Complete { version: 1 } => {
            if matches!(action, Action::Complete { .. }) {
                sqlx::query(
                    "INSERT INTO veriq_recording_migrations(owner_key,version,created_by,updated_by)
                    VALUES(?,1,?,?) ON CONFLICT(owner_key) DO NOTHING",
                )
                .bind(owner)
                .bind(actor)
                .bind(actor)
                .execute(&mut *db)
                .await
                .map_err(|_| IO)?;
            }
            let (version,unreadable):(i64,i64)=sqlx::query_as("SELECT
                COALESCE((SELECT version FROM veriq_recording_migrations WHERE owner_key=? AND deleted=0),0),
                (SELECT count(*) FROM veriq_recording_migration_issues WHERE owner_key=? AND deleted=0)")
                .bind(owner).bind(owner).fetch_one(&mut *db).await.map_err(|_|IO)?;
            json!({"version":version,"unreadable":unreadable})
        }
        _ => return Err(DENIED),
    };
    tx.commit().await.map_err(|_| IO)?;
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;
    const A: &str = r#"["https://a","editor","ws"]"#;
    fn root() -> tempfile::TempDir {
        let d = tempfile::tempdir().unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(d.path(), fs::Permissions::from_mode(0o700)).unwrap();
        }
        d
    }
    fn draft(title: &str) -> Value {
        json!({"id":Uuid::new_v4().to_string(),"title":title,"kind":"READ","roleKey":"",
            "environmentVersionId":"","catalogVersionId":"","datasetVersionId":"",
            "dataRowKeys":[],"datasetBindings":{},"prepare":[],"steps":[],"SUCCESS":[],"FAILURE":[],
            "CANCELLED":[],"annotations":[],"proposals":[]})
    }
    async fn run(d: &tempfile::TempDir, owner: &str, request: Value) -> Result<Value> {
        execute(&Store::default(), d.path(), owner, "editor", request).await
    }
    #[tokio::test]
    async fn prefix_preserves_v1_draft_and_revision() {
        let d = root();
        let doc = draft("Legacy");
        let id = doc["id"].as_str().unwrap();
        {
            let store = Store::default();
            let mut db = store.open(d.path()).await.unwrap();
            sqlx::Executor::execute(&mut *db, SCHEMA).await.unwrap();
            sqlx::query("INSERT INTO recording_drafts(owner_key,business_id,revision,title,title_search,body,created_by,updated_by)
                VALUES(?,?,7,'Legacy','legacy',?,'editor','editor')")
                .bind(A).bind(id).bind(doc.to_string()).execute(&mut *db).await.unwrap();
        }
        for _ in 0..2 {
            let response = run(&d, A, json!({"action":"get","id":id})).await.unwrap();
            assert_eq!(response["draft"], doc);
            assert_eq!(response["revision"], 7);
        }
    }
    #[tokio::test]
    async fn repeated_checkouts_reuse_a_private_session() {
        let d = root();
        let store = Store::default();
        let mut conn = store.open(d.path()).await.unwrap();
        sqlx::query("CREATE TEMP TABLE veriq_reused(v INTEGER)")
            .execute(&mut *conn)
            .await
            .unwrap();
        drop(conn);
        let mut next = store.open(d.path()).await.unwrap();
        sqlx::query("SELECT * FROM veriq_reused")
            .execute(&mut *next)
            .await
            .unwrap();
        let other = Store::default();
        let mut isolated = other.open(d.path()).await.unwrap();
        assert!(
            sqlx::query("SELECT * FROM veriq_reused")
                .execute(&mut *isolated)
                .await
                .is_err()
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(
                d.path().join("recordings"),
                fs::Permissions::from_mode(0o755),
            )
            .unwrap();
            assert_eq!(store.open(d.path()).await.err(), Some(DENIED));
        }
    }
    #[tokio::test]
    async fn reopening_conflicts_and_scopes() {
        let d = root();
        let mut doc = draft("Äbc 自测");
        let id = doc["id"].clone();
        let put = |doc: &Value, revision: i64| json!({"action":"put","draft":doc,"expectedRevision":revision});
        let get = json!({"action":"get","id":id});
        assert_eq!(run(&d, A, put(&doc, 0)).await.unwrap()["revision"], 1);
        assert_eq!(run(&d, A, get.clone()).await.unwrap()["draft"], doc);
        for other in [
            r#"["https://b","editor","ws"]"#,
            r#"["https://a","other","ws"]"#,
            r#"["https://a","editor","w2"]"#,
        ] {
            assert!(run(&d, other, get.clone()).await.is_err());
            assert_eq!(run(&d, other, put(&doc, 0)).await.unwrap()["revision"], 1);
        }
        assert_eq!(run(&d, A, put(&doc, 0)).await, Err("DRAFT_CONFLICT"));
        doc["title"] = json!("latest");
        let alternative = put(&doc, 1);
        let (left, right) = tokio::join!(run(&d, A, alternative.clone()), run(&d, A, alternative));
        assert!(matches!(
            (&left, &right),
            (Ok(_), Err("DRAFT_CONFLICT")) | (Err("DRAFT_CONFLICT"), Ok(_))
        ));
        assert_eq!(
            run(&d, A, get).await.unwrap(),
            json!({"revision":2,"draft":doc})
        );
        let mut db = Store::default().open(d.path()).await.unwrap();
        let audit: (i64, String, String) = sqlx::query_as(
            "SELECT id,created_by,updated_by FROM veriq_recording_drafts WHERE owner_key=?",
        )
        .bind(A)
        .fetch_one(&mut *db)
        .await
        .unwrap();
        assert_eq!(audit, (10000, "editor".to_string(), "editor".to_string()));
    }
    #[tokio::test]
    async fn imports_resume_and_do_not_overwrite() {
        let d = root();
        let mut doc = draft("Äbc 自测");
        let other = draft("ÄBD 自测");
        let status = json!({"action":"migration"});
        assert_eq!(run(&d, A, status.clone()).await.unwrap()["version"], 0);
        for v in [&doc, &other] {
            run(&d, A, json!({"action":"import","draft":v}))
                .await
                .unwrap();
        }
        doc["title"] = json!("legacy");
        run(&d, A, json!({"action":"import","draft":doc}))
            .await
            .unwrap();
        let bad = Uuid::new_v4().to_string();
        for _ in 0..2 {
            run(&d, A, json!({"action":"legacyIssue","id":bad}))
                .await
                .unwrap();
        }
        for id in [json!(bad), doc["id"].clone()] {
            assert_eq!(
                run(&d, A, json!({"action":"legacyHandled","id":id}))
                    .await
                    .unwrap(),
                true
            );
        }
        let done = json!({"version":1,"unreadable":1});
        assert_eq!(
            run(&d, A, json!({"action":"complete","version":1}))
                .await
                .unwrap(),
            done
        );
        assert_eq!(run(&d, A, status).await.unwrap(), done);
        let query = |p| json!({"action":"page","query":{"q":"äB","size":1,"page":p}});
        let page = run(&d, A, query(2)).await.unwrap();
        assert_eq!(page["total"], 2);
        assert_eq!(page["items"][0]["label"], "Äbc 自测");
        assert_eq!(run(&d, A, query(3)).await.unwrap()["items"], json!([]));
        assert!(run(&d, A, query(0)).await.is_err());
        assert!(
            run(&d, A, json!({"action":"get","id":doc["id"],"path":"x"}))
                .await
                .is_err()
        );
        doc["accessToken"] = json!("unsafe");
        assert!(
            run(
                &d,
                A,
                json!({"action":"put","draft":doc,"expectedRevision":1})
            )
            .await
            .is_err()
        );
    }
    #[cfg(unix)]
    #[tokio::test]
    async fn private_storage_rejects_links_and_unknown_versions() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let d = root();
        let dir = drafts(d.path()).unwrap();
        let db = dir.join("editor.sqlite");
        let outside = d.path().join("outside");
        fs::write(&outside, b"untouched").unwrap();
        symlink(&outside, &db).unwrap();
        assert!(Store::default().open(d.path()).await.is_err());
        assert_eq!(fs::read(&outside).unwrap(), b"untouched");
        fs::remove_file(&db).unwrap();
        let mut conn = Store::default().open(d.path()).await.unwrap();
        assert_eq!(
            fs::metadata(&db).unwrap().permissions().mode() & 0o777,
            0o600
        );
        sqlx::query("PRAGMA user_version = 99")
            .execute(&mut *conn)
            .await
            .unwrap();
        drop(conn);
        assert!(run(&d, A, json!({"action":"migration"})).await.is_err());
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(Store::default().open(d.path()).await.is_err());
    }
}
