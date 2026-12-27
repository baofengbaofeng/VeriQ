use super::*;
use tokio::io::AsyncWriteExt;
pub(super) async fn workspace_file(
    r: &Request<'_>,
    wid: &str,
    aid: &str,
    artifact: &str,
) -> Result<Response> {
    let mut tx = r.app.pool.begin().await?;
    let uid = auth::actor(&mut tx, r).await?;
    let grant = auth::access(&mut tx, uid, wid).await?;
    checked(grant.download && grant.environment, FORBIDDEN)?;
    let hash: Vec<u8> = query_scalar(
        "SELECT f.digest FROM veriq_artifacts f JOIN veriq_attempts a ON \
            a.workspace_id=f.workspace_id AND a.id=f.attempt_id
        WHERE f.workspace_id=? AND a.public_id=? AND f.public_id=? AND f.deleted=0 AND \
            a.deleted=0",
    )
    .bind(grant.w)
    .bind(aid)
    .bind(artifact)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    deliver(r, aid, &hex::encode(hash), Some(wid)).await
}
pub(super) async fn download(r: &Request<'_>, aid: &str, hash: &str) -> Result<Response> {
    deliver(r, aid, hash, None).await
}
async fn deliver(r: &Request<'_>, aid: &str, hash: &str, wid: Option<&str>) -> Result<Response> {
    let mut tx = r.app.pool.begin().await?;
    let uid = auth::actor(&mut tx, r).await?;
    auth::report_scope(&mut tx, r, aid).await?;
    let expected = hex::decode(hash).map_err(|_| INVALID)?;
    let key:String=query_scalar("SELECT f.object_key FROM veriq_artifacts f JOIN veriq_attempts a ON \
            a.id=f.attempt_id JOIN veriq_effective_memberships m ON m.workspace_id=a.workspace_id JOIN \
            veriq_workspaces w ON w.id=m.workspace_id WHERE a.public_id=? AND a.evidence NOT IN ('RETIRING',\
            'RETIRED') AND f.digest=? AND m.account_id=? AND m.deleted=0 AND JSON_CONTAINS(m.permissions,\
            JSON_QUOTE('download')) AND w.deleted=0 AND f.deleted=0 FOR SHARE")
        .bind(aid)
        .bind(&expected)
        .bind(uid)
        .fetch_one(&mut *tx).await?;
    tx.commit().await?;
    let bytes = r.app.store.get(&key).await?;
    let verified =
        tokio::task::spawn_blocking(move || (digest(&bytes) == expected).then_some(bytes))
            .await
            .map_err(|_| BUSY)?
            .ok_or(Fault(410, "EVIDENCE_CORRUPT"))?;
    r.recheck().await?;
    let mut tx = r.app.pool.begin().await?;
    checked(auth::actor(&mut tx, r).await? == uid, FORBIDDEN)?;
    if let Some(wid) = wid {
        let current = auth::access(&mut tx, uid, wid).await?;
        checked(current.environment && current.download, FORBIDDEN)?;
    }
    let workspace:i64=query_scalar("SELECT f.workspace_id FROM veriq_artifacts f JOIN veriq_attempts a ON \
            f.attempt_id=a.id JOIN veriq_effective_memberships m ON m.workspace_id=f.workspace_id JOIN \
            veriq_workspaces w ON w.id=m.workspace_id WHERE a.public_id=? AND a.evidence NOT IN ('RETIRING',\
            'RETIRED') AND f.object_key=? AND f.digest=UNHEX(?) AND f.deleted=0 AND m.account_id=? AND \
            m.deleted=0 AND JSON_CONTAINS(m.permissions,JSON_QUOTE('download')) AND w.deleted=0 FOR \
            SHARE").bind(aid).bind(&key).bind(hash).bind(uid).fetch_optional(&mut *tx).await?.ok_or(FORBIDDEN)?;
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
use object_store::{ObjectStore, ObjectStoreExt};
#[derive(Clone)]
pub(super) enum Store {
    Local(PathBuf),
    #[cfg(feature = "s3")]
    Bucket(Arc<object_store::limit::LimitStore<object_store::aws::AmazonS3>>),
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
                            .with_connect_timeout(Duration::from_secs(5))
                            .with_pool_idle_timeout(Duration::from_secs(60))
                            .with_pool_max_idle_per_host(8)
                            .with_timeout(Duration::from_secs(15)),
                    )
                    .build()?;
                return Ok(Self::Bucket(Arc::new(
                    object_store::limit::LimitStore::new(s3, 8),
                )));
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
    pub(super) async fn put(&self, key: &str, bytes: &[u8]) -> Result<()> {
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
                bounded(s3.put(&key.into(), bytes.to_vec().into()))
                    .await?
                    .map_err(|_| BUSY)?;
                let persisted = self.get(key).await?;
                checked(persisted == bytes, BUSY)?;
            }
        }
        Ok(())
    }
    pub(super) async fn remove_object(&self, key: &str) -> Result<()> {
        match self {
            Self::Local(root) => match tokio::fs::remove_file(root.join(key)).await {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(_) => Err(BUSY),
            },
            #[cfg(feature = "s3")]
            Self::Bucket(s3) => {
                // A DELETE without a version id creates another marker even
                // when a previous retirement already hid the current object.
                // Keep historical versions under the bucket lifecycle policy.
                let path = key.into();
                match bounded(s3.head(&path)).await? {
                    Err(object_store::Error::NotFound { .. }) => return Ok(()),
                    Ok(_) => (),
                    Err(_) => return Err(BUSY),
                }
                match bounded(s3.delete(&path)).await? {
                    Ok(()) | Err(object_store::Error::NotFound { .. }) => (),
                    Err(_) => return Err(BUSY),
                }
                match bounded(s3.head(&path)).await? {
                    Err(object_store::Error::NotFound { .. }) => Ok(()),
                    _ => Err(BUSY),
                }
            }
        }
    }
    pub(super) async fn get(&self, key: &str) -> Result<Vec<u8>> {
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
                let result = bounded(s3.get(&key.into())).await?.map_err(|_| BUSY)?;
                checked(result.meta.size <= uploads::MAX_BYTES as u64, BUSY)?;
                Ok(bounded(result.bytes()).await?.map_err(|_| BUSY)?.to_vec())
            }
        }
    }
}

// Include waiting for a transfer permit in the deadline. LimitStore retains
// the permit for the response stream and releases it on cancellation.
#[cfg(feature = "s3")]
async fn bounded<T>(request: impl Future<Output = T>) -> Result<T> {
    tokio::time::timeout(Duration::from_secs(20), request)
        .await
        .map_err(|_| BUSY)
}
