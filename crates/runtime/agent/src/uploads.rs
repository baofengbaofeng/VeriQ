//! Durable upload queue. Server acknowledgements are authoritative on restart,
//! but must match the local prefix before we send any later chunks.
use crate::{Runtime, journal::digest, transport::Assignment};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::Path;
use tokio::io::AsyncReadExt;

const CHUNK: usize = 1024 * 1024;
const MAX_BYTES: u64 = 128 * CHUNK as u64;
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct File {
    #[serde(skip_serializing)]
    name: String,
    sha256: String,
    size: u64,
}
pub(super) fn plan(terminal: &Value) -> Result<Vec<File>> {
    let files: Vec<File> = serde_json::from_value(terminal["artifacts"].clone())?;
    ensure!(files.len() <= 4, "too many files");
    for (i, f) in files.iter().enumerate() {
        ensure!(
            matches!(
                f.name.as_str(),
                "screenshot.png" | "trace.zip" | "video.webm" | "downloads.tar"
            ) && (1..=MAX_BYTES).contains(&f.size)
                && f.sha256.len() == 64
                && f.sha256
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
                && files[..i]
                    .iter()
                    .all(|p| p.name != f.name && p.sha256 != f.sha256),
            "invalid artifact"
        );
    }
    Ok(files)
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Cursor {
    size: u64,
    offset: u64,
    complete: bool,
    chunks: Vec<String>,
    chunk_size: usize,
}
impl Cursor {
    fn validate(&self, size: u64) -> Result<()> {
        ensure!(
            self.size == size
                && self.chunk_size == CHUNK
                && self.offset <= size
                && (self.offset == size || self.offset.is_multiple_of(CHUNK as u64))
                && (!self.complete || self.offset == size)
                && self.chunks.len() == self.offset.div_ceil(CHUNK as u64) as usize
                && self.chunks.iter().all(|s| s.len() == 64
                    && s.bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())),
            "invalid upload cursor"
        );
        Ok(())
    }
    async fn record(&self, rt: &Runtime, a: &Assignment, hash: &str) -> Result<()> {
        let written=sqlx::query("INSERT INTO upload_queue(attempt,sha256,size_bytes,confirmed_bytes,chunks,sealed) VALUES(?,?,?,?,?,?)
           ON CONFLICT(attempt,sha256) DO UPDATE SET confirmed_bytes=excluded.confirmed_bytes, chunks=excluded.chunks,
           sealed=excluded.sealed,updated_at=CURRENT_TIMESTAMP WHERE size_bytes=excluded.size_bytes AND
           confirmed_bytes<=excluded.confirmed_bytes AND sealed<=excluded.sealed")
           .bind(a.attempt_id.to_string()).bind(hash).bind(self.size as i64).bind(self.offset as i64)
           .bind(serde_json::to_string(&self.chunks)?).bind(self.complete).execute(&rt.db.0).await?;
        ensure!(written.rows_affected() == 1, "upload cursor regressed");
        Ok(())
    }
}

pub(super) enum Operation {
    Query,
    Put {
        offset: u64,
        sum: String,
        bytes: Vec<u8>,
    },
    Seal,
}

pub(super) async fn transfer(
    rt: &Runtime,
    a: &Assignment,
    dir: &Path,
    file: &File,
    receipt: Option<uuid::Uuid>,
) -> Result<()> {
    let hash = &file.sha256;
    let mut state = rt.api.transfer(a, hash, Operation::Query, receipt).await?;
    state.validate(file.size)?;
    if state.complete {
        return state.record(rt, a, hash).await;
    }
    let mut input = crate::executor::open(&dir.join("evidence").join(&file.name)).await?;
    ensure!(
        input.metadata().await?.len() == file.size,
        "artifact size mismatch"
    );
    let mut hasher = Sha256::new();
    let mut offset = 0;
    let mut sums = vec![];
    while offset < file.size {
        let length = (file.size - offset).min(CHUNK as u64) as usize;
        let mut bytes = vec![0; length];
        input.read_exact(&mut bytes).await?;
        let (updated, bytes, sum) = tokio::task::spawn_blocking(move || {
            hasher.update(&bytes);
            let sum = digest(&bytes);
            (hasher, bytes, sum)
        })
        .await?;
        hasher = updated;
        sums.push(sum.clone());
        let end = offset + length as u64;
        if offset < state.offset {
            ensure!(
                state.chunks.get(sums.len() - 1) == Some(&sum),
                "confirmed artifact changed"
            );
        } else {
            if end == file.size {
                ensure!(
                    hex::encode(hasher.clone().finalize()) == *hash,
                    "local artifact digest mismatch"
                );
            }
            state = rt
                .api
                .transfer(a, hash, Operation::Put { offset, sum, bytes }, receipt)
                .await?;
            state.validate(file.size)?;
            ensure!(
                state.offset == end && state.chunks == sums,
                "chunk acknowledgment mismatch"
            );
        }
        if state.offset == end {
            state.record(rt, a, hash).await?;
        }
        offset = end;
    }
    ensure!(
        hex::encode(hasher.finalize()) == *hash,
        "artifact digest mismatch"
    );
    let sealed = rt.api.transfer(a, hash, Operation::Seal, receipt).await?;
    sealed.validate(file.size)?;
    ensure!(
        sealed.complete && sealed.chunks == sums,
        "evidence not sealed"
    );
    sealed.record(rt, a, hash).await
}

pub(super) async fn manifest(
    rt: &Runtime,
    a: &Assignment,
    dir: &Path,
    files: &[File],
    sequence: i64,
    terminal: &Value,
) -> Result<Value> {
    let mut hashes = Vec::new();
    for file in files {
        transfer(rt, a, dir, file, None)
            .await
            .context("upload evidence")?;
        hashes.push(&file.sha256);
    }
    Ok(json!({"artifacts":hashes,"eventCount":sequence,"reason":terminal["reason"]}))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn refuse_incomplete_or_forged_acknowledgments() {
        let mut cursor = Cursor {
            size: CHUNK as u64 + 1,
            offset: CHUNK as u64,
            complete: false,
            chunks: vec!["a".repeat(64)],
            chunk_size: CHUNK,
        };
        assert!(cursor.validate(cursor.size).is_ok());
        cursor.complete = true;
        assert!(cursor.validate(cursor.size).is_err());
        cursor.complete = false;
        cursor.offset -= 1;
        assert!(cursor.validate(cursor.size).is_err());
        cursor.offset = cursor.size;
        assert!(cursor.validate(cursor.size).is_err());
    }
}
