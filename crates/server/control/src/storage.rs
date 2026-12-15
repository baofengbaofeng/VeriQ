use super::*;
use tokio::io::AsyncWriteExt;
async fn authorize(db: &mut Db, r: &Request<'_>, aid: &str) -> Result<(i64, i64)> {
    let d = runtime::device(db, r).await?;
    let a = runtime::attempt(
        db,
        &d,
        aid,
        header(r.headers, "x-fencing-token").ok_or(UNAUTH)?,
        Some(header(r.headers, "x-lease-token").ok_or(UNAUTH)?),
    )
    .await?;
    checked(
        runtime::active(&a)
            && matches!(
                a.get::<String, _>("phase").as_str(),
                "ACTIVATED" | "RUNNING"
            ),
        CONFLICT,
    )?;
    Ok((d.w, a.get("id")))
}
pub(super) async fn upload(r: &Request<'_>, aid: &str, hash: &str) -> Result<Response> {
    let aid = Uuid::parse_str(aid).map_err(|_| INVALID)?.to_string();
    let mut tx = r.app.pool.begin().await?;
    let (w, pk) = authorize(&mut tx, r, &aid).await?;
    tx.commit().await?;
    let bytes = r.body.to_vec();
    let (bytes, computed) = tokio::task::spawn_blocking(move || {
        let h = digest(&bytes);
        (bytes, h)
    })
    .await
    .map_err(|_| BUSY)?;
    checked(hex::encode(&computed) == hash, INVALID)?;
    let key = format!("{w}/{aid}/{hash}");
    r.app.store.put(&key, &bytes).await?;
    let mut tx = r.app.pool.begin().await?;
    checked(authorize(&mut tx, r, &aid).await? == (w, pk), FORBIDDEN)?;
    query("INSERT INTO artifacts(workspace_id,public_id,attempt_id,digest,size_bytes,object_key) VALUES(?,?,?,?,?,?) ON DUPLICATE KEY UPDATE id=id").bind(w).bind(id()).bind(pk).bind(computed).bind(bytes.len() as i64).bind(key).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(response(json!({"sha256":hash})))
}
pub(super) async fn download(r: &Request<'_>, aid: &str, hash: &str) -> Result<Response> {
    let mut tx = r.app.pool.begin().await?;
    let uid = auth::actor(&mut tx, r).await?;
    let expected = hex::decode(hash).map_err(|_| INVALID)?;
    let key:String=query_scalar("SELECT f.object_key FROM artifacts f JOIN attempts a ON a.id=f.attempt_id JOIN memberships m ON m.workspace_id=a.workspace_id JOIN workspaces w ON w.id=m.workspace_id WHERE a.public_id=? AND f.digest=? AND m.account_id=? AND m.deleted=0 AND w.deleted=0 AND f.deleted=0 FOR SHARE").bind(aid).bind(&expected).bind(uid).fetch_one(&mut *tx).await?;
    tx.commit().await?;
    let bytes = r.app.store.get(&key).await?;
    let verified =
        tokio::task::spawn_blocking(move || (digest(&bytes) == expected).then_some(bytes))
            .await
            .map_err(|_| BUSY)?
            .ok_or(Fault(410, "EVIDENCE_CORRUPT"))?;
    let mut tx = r.app.pool.begin().await?;
    checked(auth::actor(&mut tx, r).await? == uid, FORBIDDEN)?;
    let workspace:i64=query_scalar("SELECT f.workspace_id FROM artifacts f JOIN attempts a ON f.attempt_id=a.id JOIN memberships m ON m.workspace_id=f.workspace_id JOIN workspaces w ON w.id=m.workspace_id WHERE a.public_id=? AND f.object_key=? AND f.digest=UNHEX(?) AND f.deleted=0 AND m.account_id=? AND m.deleted=0 AND w.deleted=0 FOR SHARE").bind(aid).bind(&key).bind(hash).bind(uid).fetch_optional(&mut *tx).await?.ok_or(FORBIDDEN)?;
    audit(
        &mut tx,
        workspace,
        &uid.to_string(),
        "artifact.read",
        aid,
        r.rid,
    )
    .await?;
    tx.commit().await?;
    Ok((
        [
            ("content-type", "application/octet-stream"),
            ("content-disposition", "attachment"),
            ("x-content-type-options", "nosniff"),
        ],
        verified,
    )
        .into_response())
}

#[cfg(feature = "s3")]
use object_store::ObjectStore;
#[derive(Clone)]
pub(super) enum Store {
    Local(PathBuf),
    #[cfg(feature = "s3")]
    Bucket(Arc<object_store::aws::AmazonS3>),
}
impl Store {
    pub async fn open() -> anyhow::Result<Self> {
        if let Ok(bucket) = std::env::var("VERIQ_S3_BUCKET") {
            #[cfg(feature = "s3")]
            {
                let endpoint = std::env::var("AWS_ENDPOINT")?;
                let local = endpoint.starts_with("http://127.0.0.1:");
                let s3 = object_store::aws::AmazonS3Builder::from_env()
                    .with_bucket_name(bucket)
                    .with_endpoint(endpoint)
                    .with_allow_http(local)
                    .with_client_options(
                        object_store::ClientOptions::new()
                            .with_allow_http(local)
                            .with_timeout(Duration::from_secs(15)),
                    )
                    .build()?;
                return Ok(Self::Bucket(Arc::new(s3)));
            }
            #[cfg(not(feature = "s3"))]
            {
                let _ = bucket;
                anyhow::bail!("Build veriq-server with --features s3 for bucket storage")
            }
        }
        anyhow::ensure!(
            std::env::var("VERIQ_MODE").as_deref() != Ok("cluster"),
            "Cluster requires a shared bucket"
        );
        let root =
            PathBuf::from(std::env::var("VERIQ_STORE").unwrap_or_else(|_| "work/artifacts".into()));
        tokio::fs::create_dir_all(&root).await?;
        Ok(Self::Local(root))
    }
    pub async fn ready(&self) -> anyhow::Result<()> {
        match self {
            Self::Local(root) => anyhow::ensure!(
                tokio::fs::metadata(root).await?.is_dir(),
                "Storage unavailable"
            ),
            #[cfg(feature = "s3")]
            Self::Bucket(s3) => {
                tokio::time::timeout(
                    Duration::from_secs(3),
                    s3.list_with_delimiter(Some(&"veriq/health".into())),
                )
                .await??;
            }
        }
        Ok(())
    }
    async fn put(&self, key: &str, bytes: &[u8]) -> Result<()> {
        match self {
            Self::Local(root) => {
                let target = root.join(key);
                let parent = target.parent().ok_or(BUSY)?;
                tokio::fs::create_dir_all(parent).await.map_err(|_| BUSY)?;
                let temp = parent.join(id());
                let mut file = tokio::fs::File::create_new(&temp).await.map_err(|_| BUSY)?;
                file.write_all(bytes).await.map_err(|_| BUSY)?;
                file.sync_all().await.map_err(|_| BUSY)?;
                drop(file);
                tokio::fs::rename(&temp, &target).await.map_err(|_| BUSY)?;
                tokio::fs::File::open(parent)
                    .await
                    .map_err(|_| BUSY)?
                    .sync_all()
                    .await
                    .map_err(|_| BUSY)?;
            }
            #[cfg(feature = "s3")]
            Self::Bucket(s3) => {
                s3.put(&key.into(), bytes.to_vec().into())
                    .await
                    .map_err(|_| BUSY)?;
                let persisted = self.get(key).await?;
                checked(persisted == bytes, BUSY)?;
            }
        }
        Ok(())
    }
    async fn get(&self, key: &str) -> Result<Vec<u8>> {
        checked(
            key.split('/')
                .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-')),
            INVALID,
        )?;
        match self {
            Self::Local(root) => tokio::fs::read(root.join(key))
                .await
                .map_err(|_| Fault(410, "EVIDENCE_MISSING")),
            #[cfg(feature = "s3")]
            Self::Bucket(s3) => {
                let result = s3.get(&key.into()).await.map_err(|_| BUSY)?;
                checked(result.meta.size <= 32 * 1024 * 1024, BUSY)?;
                Ok(result.bytes().await.map_err(|_| BUSY)?.to_vec())
            }
        }
    }
}
