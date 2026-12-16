//! Offline object transfer. The recovery driver authenticates the archive and
//! checks bucket isolation before invoking this process. No database or server
//! listener is opened. One bounded S3 pool serves the entire inventory.
use super::{digest, storage::Store, uploads};
use anyhow::{Result, ensure};
use object_store::{GetOptions, ObjectStore, ObjectStoreExt, PutMode, path::Path as Key};
use std::{io::Write, path::Path, time::Duration};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
use uuid::Uuid;

struct Entry<'a> {
    key: &'a str,
    size: u64,
    hash: &'a str,
}

fn entry(line: &str) -> Result<Entry<'_>> {
    let mut fields = line.split('\t');
    let key = fields.next().unwrap_or_default();
    let size: u64 = fields.next().unwrap_or_default().parse()?;
    let hash = fields.next().unwrap_or_default();
    let uuid = |s: &str| Uuid::parse_str(s).is_ok_and(|id| id.to_string() == s);
    let valid_key = match key.split('/').collect::<Vec<_>>().as_slice() {
        ["veriq", "skills", id, "package"] => uuid(id) && (1..=10 * 1024 * 1024).contains(&size),
        [workspace, attempt, digest] => {
            workspace
                .parse::<i64>()
                .is_ok_and(|w| w > 0 && w.to_string() == *workspace)
                && uuid(attempt)
                && *digest == hash
        }
        _ => false,
    };
    ensure!(
        fields.next().is_none()
            && size <= uploads::MAX_BYTES as u64
            && valid_key
            && hash.len() == 64
            && hash
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
        "invalid artifact inventory"
    );
    Ok(Entry { key, size, hash })
}

fn version(value: Option<String>) -> Result<String> {
    let id = value.unwrap_or_default();
    ensure!(
        !id.is_empty()
            && id.len() <= 1024
            && id != "null"
            && id != "None"
            && id.bytes().all(|b| b.is_ascii_graphic()),
        "missing or invalid S3 version"
    );
    Ok(id)
}

async fn verify(data: Vec<u8>, item: &Entry<'_>) -> Result<Vec<u8>> {
    ensure!(data.len() as u64 == item.size, "object length mismatch");
    let (data, actual) = tokio::task::spawn_blocking(move || {
        let actual = hex::encode(digest(&data));
        (data, actual)
    })
    .await?;
    ensure!(actual == item.hash, "object digest mismatch");
    Ok(data)
}

async fn transfer(
    store: &dyn ObjectStore,
    objects: &Path,
    item: Entry<'_>,
    restore: bool,
) -> Result<String> {
    let key = Key::parse(item.key)?;
    let path = objects.join(item.key);
    let id = if restore {
        let meta = tokio::fs::symlink_metadata(&path).await?;
        ensure!(
            meta.is_file() && meta.len() == item.size && path.canonicalize()? == path,
            "invalid restore input"
        );
        let data = verify(tokio::fs::read(&path).await?, &item).await?;
        let put = store
            .put_opts(&key, data.into(), PutMode::Create.into())
            .await?;
        version(put.version)?
    } else {
        version(store.head(&key).await?.version)?
    };
    let response = store
        .get_opts(
            &key,
            GetOptions {
                version: Some(id.clone()),
                ..Default::default()
            },
        )
        .await?;
    ensure!(
        response.meta.version.as_ref() == Some(&id) && response.meta.size == item.size,
        "object version mismatch"
    );
    let data = verify(response.bytes().await?.into(), &item).await?;
    if restore {
        ensure!(
            store.head(&key).await?.version.as_ref() == Some(&id),
            "object superseded"
        );
    } else {
        let parent = path.parent().unwrap();
        tokio::fs::create_dir_all(parent).await?;
        ensure!(parent.canonicalize()? == parent, "linked capture directory");
        let mut file = tokio::fs::File::create_new(path).await?;
        file.write_all(&data).await?;
        file.sync_all().await?;
    }
    Ok(id)
}

pub async fn transfer_objects(root: &Path, restore: bool) -> Result<()> {
    let objects = root.canonicalize()?.join("objects");
    ensure!(
        objects.canonicalize()? == objects,
        "invalid object directory"
    );
    ensure!(
        std::env::var("VERIQ_S3_BUCKET").is_ok(),
        "S3 target required"
    );
    let Store::Bucket(pool) = Store::open().await? else {
        anyhow::bail!("S3 required")
    };
    let inventory = tokio::fs::File::open(root.join("artifacts.tsv")).await?;
    let mut lines = tokio::io::BufReader::new(inventory).lines();
    let mut out = std::io::stdout();
    while let Some(row) = lines.next_line().await? {
        let item = entry(&row)?;
        let key = item.key;
        let id = tokio::time::timeout(
            Duration::from_secs(90),
            transfer(pool.as_ref(), &objects, item, restore),
        )
        .await??;
        writeln!(out, "{key}\t{id}")?;
    }
    out.flush()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn inventory_and_version_cannot_redirect_transfers_or_fake_records() {
        let hash = "a".repeat(64);
        let attempt = Uuid::new_v4();
        let row = format!("10000/{attempt}/{hash}\t1\t{hash}");
        assert!(entry(&row).is_ok());
        let package = format!("veriq/skills/{attempt}/package\t2\t{hash}");
        assert!(entry(&package).is_ok());
        for bad in [
            package.replace(&attempt.to_string(), ".."),
            package.replace("package", "package/extra"),
            package.replace("skills", "other"),
            package.replace("\t2\t", "\t10485761\t"),
            package.replace("\t2\t", "\t0\t"),
        ] {
            assert!(entry(&bad).is_err());
        }
        for bad in [
            row.replace("10000", ".."),
            row.replace(&attempt.to_string(), "other"),
            row.replace("\t1\t", "\t134217729\t"),
            row.replacen(&hash, &"b".repeat(64), 1),
            format!("{row}\textra"),
            format!("{row}b"),
        ] {
            assert!(entry(&bad).is_err());
        }
        for bad in ["null", "None", "", "a\tb", "first\nsecond"] {
            assert!(version(Some(bad.into())).is_err());
        }
    }
}
