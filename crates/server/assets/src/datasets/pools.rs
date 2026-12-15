//! Only operator-registered, read-only sources reach this registry. A checkout
//! retains its slot during the read. Never hold the registry lock over I/O.
use super::*;
pub(crate) mod evidence;
use std::sync::{Arc, Mutex};
use tokio::{
    sync::{OnceCell, Semaphore},
    time::Instant,
};

const MAX_SOURCES: usize = 16;
const WIDTH: u32 = 2;
const IDLE: Duration = Duration::from_secs(60);
const CONNECT: Duration = Duration::from_secs(3);
const LIFETIME: Duration = Duration::from_secs(900);
const BUSY: AssetError = AssetError {
    code: "SOURCE_BUSY",
    status: 429,
};

enum Driver {
    Http(reqwest::Client),
    MySql(sqlx::MySqlPool),
    Postgres(sqlx::PgPool),
    #[cfg(feature = "mongodb")]
    Mongo(mongodb::Client),
    #[cfg(feature = "oracle")]
    Oracle(oracle::pool::Pool),
}

struct Slot {
    driver: OnceCell<Driver>,
    readers: Arc<Semaphore>,
}

type Key = [u8; 32];
type Registry = BTreeMap<Key, (Instant, Arc<Slot>)>;
static POOLS: Mutex<Registry> = Mutex::new(BTreeMap::new());

fn key(alias: &str, source: &Source) -> Key {
    let mut h = Sha256::new();
    h.update(source.workspace.to_be_bytes());
    if let Some(ip) = source.address {
        h.update([1]);
        h.update(ip.to_string().as_bytes());
    } else {
        h.update([0]);
    }
    for value in [
        Some(alias),
        Some(&source.kind),
        Some(&source.url),
        source.ca_pem.as_deref(),
        #[cfg(feature = "oracle")]
        source.username.as_deref(),
        #[cfg(feature = "oracle")]
        source.password.as_deref(),
    ] {
        if let Some(value) = value {
            h.update((value.len() as u64).to_be_bytes());
            h.update(value.as_bytes());
        } else {
            h.update(u64::MAX.to_be_bytes());
        }
    }
    h.finalize().into()
}

fn checkout(key: Key) -> Result<Arc<Slot>> {
    let mut entries = POOLS.lock().map_err(|_| SOURCE_ERROR)?;
    if let Some((last, slot)) = entries.get_mut(&key) {
        *last = Instant::now();
        return Ok(slot.clone());
    }
    let retired = if entries.len() >= MAX_SOURCES {
        let oldest = entries
            .iter()
            .filter(|(_, (_, slot))| Arc::strong_count(slot) == 1)
            .min_by_key(|(_, (last, _))| *last)
            .map(|(k, _)| *k)
            .ok_or(BUSY)?;
        entries.remove(&oldest)
    } else {
        None
    };
    let slot = Arc::new(Slot {
        driver: OnceCell::new(),
        readers: Arc::new(Semaphore::new(WIDTH as usize)),
    });
    entries.insert(key, (Instant::now(), slot.clone()));
    drop(entries);
    drop(retired);
    // One sweeper for the registry, including MongoDB topology monitors.
    // No task is left per evicted alias when many sources rotate.
    static CLEANER: Mutex<Option<tokio::task::JoinHandle<()>>> = Mutex::new(None);
    let mut cleaner = CLEANER.lock().map_err(|_| SOURCE_ERROR)?;
    if cleaner.as_ref().is_none_or(|task| task.is_finished()) {
        *cleaner = Some(tokio::spawn(async {
            loop {
                tokio::time::sleep(IDLE).await;
                let expired = if let Ok(mut entries) = POOLS.lock() {
                    entries
                        .extract_if(.., |_, (last, slot)| {
                            last.elapsed() >= IDLE * 2 && Arc::strong_count(slot) == 1
                        })
                        .collect::<Vec<_>>()
                } else {
                    return;
                };
                drop(expired);
            }
        }));
    }
    Ok(slot)
}

async fn connect(source: &Source) -> Result<Driver> {
    if source.ca_pem.is_some() && source.kind != "HTTP" {
        return Err(SOURCE_ERROR);
    }
    match source.kind.as_str() {
        "HTTP" => Ok(Driver::Http(http_client(source)?)),
        "MYSQL" => sqlx::mysql::MySqlPoolOptions::new()
            .max_connections(WIDTH)
            .idle_timeout(IDLE)
            .max_lifetime(LIFETIME)
            .acquire_timeout(CONNECT)
            .connect_lazy(&source.url)
            .map(Driver::MySql)
            .map_err(|_| SOURCE_ERROR),
        "POSTGRESQL" => sqlx::postgres::PgPoolOptions::new()
            .max_connections(WIDTH)
            .idle_timeout(IDLE)
            .max_lifetime(LIFETIME)
            .acquire_timeout(CONNECT)
            .connect_lazy(&source.url)
            .map(Driver::Postgres)
            .map_err(|_| SOURCE_ERROR),
        #[cfg(feature = "mongodb")]
        "MONGODB" => {
            let mut options = mongodb::options::ClientOptions::parse(&source.url)
                .await
                .map_err(|_| SOURCE_ERROR)?;
            options.max_pool_size = Some(WIDTH);
            options.min_pool_size = Some(0);
            options.max_idle_time = Some(IDLE);
            options.server_selection_timeout = Some(CONNECT);
            options.connect_timeout = Some(CONNECT);
            mongodb::Client::with_options(options)
                .map(Driver::Mongo)
                .map_err(|_| SOURCE_ERROR)
        }
        #[cfg(feature = "oracle")]
        "ORACLE" => {
            let user = source.username.clone().ok_or(SOURCE_ERROR)?;
            let pass = zeroize::Zeroizing::new(source.password.clone().ok_or(SOURCE_ERROR)?);
            let url = source.url.clone();
            let permit = ORACLE_SLOTS.try_acquire().map_err(|_| BUSY)?;
            tokio::task::spawn_blocking(move || {
                let _permit = permit;
                oracle::pool::PoolBuilder::new(user, pass.as_str(), url)
                    .min_connections(0)
                    .max_connections(WIDTH)
                    .connection_increment(1)
                    .get_mode(oracle::pool::GetMode::TimedWait(CONNECT))
                    .timeout(IDLE)?
                    .max_lifetime_connection(LIFETIME)?
                    .ping_interval(Some(Duration::from_secs(10)))?
                    .ping_timeout(CONNECT)?
                    .build()
                    .map(Driver::Oracle)
            })
            .await
            .map_err(|_| SOURCE_ERROR)?
            .map_err(|_| SOURCE_ERROR)
        }
        _ => Err(INVALID),
    }
}

pub(super) async fn http(
    alias: &str,
    source: &Source,
) -> Result<(reqwest::Client, impl Send + use<>)> {
    let slot = checkout(key(alias, source))?;
    let guard = slot.readers.clone().try_acquire_owned().map_err(|_| BUSY)?;
    let Driver::Http(client) = slot.driver.get_or_try_init(|| connect(source)).await? else {
        return Err(SOURCE_ERROR);
    };
    Ok((client.clone(), (slot, guard)))
}

pub(super) async fn read(alias: &str, source: &Source) -> Result<Vec<Value>> {
    let slot = checkout(key(alias, source))?;
    let _permit = tokio::time::timeout(CONNECT, slot.readers.acquire())
        .await
        .map_err(|_| BUSY)?
        .map_err(|_| BUSY)?;
    let driver = slot.driver.get_or_try_init(|| connect(source)).await?;
    // The sentinel row prevents truncation of immutable snapshots.
    const QUERY: &str = "SELECT row_json FROM veriq_dataset ORDER BY row_key LIMIT 10001";
    match driver {
        Driver::Http(client) => http_rows(client, &source.url).await,
        Driver::MySql(pool) => collect(sqlx::query_scalar(QUERY).fetch(pool)).await,
        Driver::Postgres(pool) => collect(sqlx::query_scalar(QUERY).fetch(pool)).await,
        #[cfg(feature = "mongodb")]
        Driver::Mongo(client) => mongo(client).await,
        #[cfg(feature = "oracle")]
        Driver::Oracle(pool) => oracle_rows(pool.clone()).await,
    }
}

pub(crate) fn occupancy() -> (usize, usize) {
    let Ok(entries) = POOLS.lock() else {
        return (0, 0);
    };
    (
        entries.len(),
        entries
            .values()
            .map(|(_, slot)| WIDTH as usize - slot.readers.available_permits())
            .sum(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn checkout_separates_authority_and_never_evicts_a_live_source() {
        let mut source: Source = serde_json::from_value(
            json!({"kind":"HTTP","url":"https://example.test/data","workspace":42}),
        )
        .unwrap();
        let hash = key("a", &source);
        let first = checkout(hash).unwrap();
        assert!(Arc::ptr_eq(&first, &checkout(hash).unwrap()));
        assert_ne!(hash, key("b", &source));
        source.workspace += 1;
        assert_ne!(hash, key("a", &source));
        source.workspace -= 1;
        source.ca_pem = Some("private".into());
        assert_ne!(hash, key("a", &source));
        source.ca_pem = None;
        source.url.push_str("?new");
        assert_ne!(hash, key("a", &source));
        let _a = first.readers.try_acquire().unwrap();
        let _b = first.readers.try_acquire().unwrap();
        assert!(first.readers.try_acquire().is_err());
        for i in 0..MAX_SOURCES + 2 {
            drop(checkout(key(&i.to_string(), &source)).unwrap());
        }
        assert!(Arc::ptr_eq(&first, &checkout(hash).unwrap()));
        assert!(occupancy().0 <= MAX_SOURCES);
    }

    #[tokio::test]
    #[ignore = "requires a disposable VERIQ_TEST_DATABASE_URL"]
    async fn mysql_reuses_sessions_and_caps_open_connections() {
        let url = std::env::var("VERIQ_TEST_DATABASE_URL").unwrap();
        assert!(url.ends_with("_test"));
        let source: Source =
            serde_json::from_value(json!({"kind":"MYSQL","url":url,"workspace":7})).unwrap();
        let Driver::MySql(pool) = connect(&source).await.unwrap() else {
            panic!()
        };
        let session = || sqlx::query_scalar::<_, u64>("SELECT CONNECTION_ID()").fetch_one(&pool);
        let first = session().await.unwrap();
        // SQLx releases PoolConnection on a spawned task. Wait until the
        // previous operation has returned its connection before testing reuse.
        tokio::time::timeout(Duration::from_secs(2), async {
            while pool.num_idle() == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(first, session().await.unwrap());
        let a = pool.acquire().await.unwrap();
        let b = pool.acquire().await.unwrap();
        assert_eq!(pool.size(), 2);
        assert!(pool.try_acquire().is_none());
        drop((a, b));
        pool.close().await;
    }
}
