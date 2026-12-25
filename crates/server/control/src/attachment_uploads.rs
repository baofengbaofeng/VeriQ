//! Short-lived, owner-scoped transfers shared by console submission endpoints.
//! Final requests resolve the original bytes before normal validation and hashing.
use super::*;
use auth::Access;
use base64::{Engine, engine::general_purpose::STANDARD};

const CHUNK: usize = 512 * 1024;
const MAX_FILE: usize = 10 * 1024 * 1024;
const LIMIT: Fault = Fault(413, "ATTACHMENT_LIMIT");

pub(super) async fn receive(state: State<App>, request: axum::extract::Request) -> Response {
    static INTAKE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(8);
    let Ok(_permit) = INTAKE.try_acquire() else {
        return Fault(429, "ATTACHMENT_BUSY").render(&id());
    };
    let (parts, body) = request.into_parts();
    let bytes = axum::body::to_bytes(body, 4 * CHUNK.div_ceil(3) + 4096);
    match tokio::time::timeout(Duration::from_secs(60), bytes).await {
        Ok(Ok(body)) => http(state, parts.method, parts.uri, parts.headers, body).await,
        Ok(Err(_)) => LIMIT.render(&id()),
        Err(_) => Fault(408, "ATTACHMENT_TIMEOUT").render(&id()),
    }
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "UPPERCASE")]
pub(super) enum Purpose {
    Defect,
    Assistant,
    Requirement,
    #[serde(rename = "STEP_FILE")]
    StepFile,
}
impl Purpose {
    fn name(self) -> &'static str {
        match self {
            Self::Defect => "DEFECT",
            Self::Assistant => "ASSISTANT",
            Self::Requirement => "REQUIREMENT",
            Self::StepFile => "STEP_FILE",
        }
    }
    fn scope(self, uid: i64, upload: Uuid, size: usize, offset: usize) -> String {
        format!("{uid}:{}:{upload}:{size}:{offset}", self.name())
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Chunk {
    purpose: Purpose,
    size_bytes: usize,
    offset: usize,
    data_base64: String,
}
impl Chunk {
    fn decode(&self) -> Result<Vec<u8>> {
        checked((1..=MAX_FILE).contains(&self.size_bytes), LIMIT)?;
        checked(
            self.offset < self.size_bytes && self.offset.is_multiple_of(CHUNK),
            INVALID,
        )?;
        let expected = CHUNK.min(self.size_bytes - self.offset);
        checked(self.data_base64.len() == 4 * expected.div_ceil(3), INVALID)?;
        let bytes = STANDARD.decode(&self.data_base64).map_err(|_| INVALID)?;
        checked(bytes.len() == expected, INVALID)?;
        Ok(bytes)
    }
}

pub(super) async fn put(r: &Request<'_>, wid: &str, id: &str) -> Result<Response> {
    let upload = Uuid::parse_str(id).map_err(|_| INVALID)?;
    checked(
        r.query.is_empty() && !upload.is_nil() && upload.to_string() == id,
        INVALID,
    )?;
    let chunk: Chunk = parse(r.body)?;
    let bytes = chunk.decode()?;
    let mut tx = r.app.pool.begin().await?;
    let uid = auth::actor(&mut tx, r).await?;
    // Serialize quota reservations per member across all API replicas.
    if chunk.offset == 0 {
        query(
            "SELECT id FROM veriq_memberships WHERE account_id=? AND workspace_id=(
            SELECT id FROM veriq_workspaces WHERE public_id=?) FOR UPDATE",
        )
        .bind(uid)
        .bind(wid)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(FORBIDDEN)?;
    }
    let a = auth::access(&mut tx, uid, wid).await?;
    checked(a.edit, FORBIDDEN)?;
    let purpose = chunk.purpose.name();
    if chunk.offset == 0 {
        query(
            "INSERT INTO veriq_attachment_uploads
            (workspace_id,public_id,purpose,size_bytes,expires_at,created_by,updated_by)
            VALUES(?,?,?,?,UTC_TIMESTAMP(6)+INTERVAL 30 MINUTE,?,?) ON DUPLICATE KEY UPDATE id=id",
        )
        .bind(a.w)
        .bind(id)
        .bind(purpose)
        .bind(chunk.size_bytes as i32)
        .bind(uid)
        .bind(uid)
        .execute(&mut *tx)
        .await?;
        let quota = query(
            "SELECT COUNT(*) file_count, CAST(COALESCE(SUM(size_bytes),0) AS SIGNED) reserved_bytes
            FROM veriq_attachment_uploads
            WHERE workspace_id=? AND created_by=? AND expires_at>UTC_TIMESTAMP(6)",
        )
        .bind(a.w)
        .bind(uid)
        .fetch_one(&mut *tx)
        .await?;
        checked(
            quota.try_get::<i64, _>("file_count")? <= 200
                && quota.try_get::<i64, _>("reserved_bytes")? <= 320 * 1024 * 1024,
            Fault(429, "ATTACHMENT_BUSY"),
        )?;
    }
    let row = query("SELECT id,purpose,size_bytes,received_bytes FROM veriq_attachment_uploads
        WHERE workspace_id=? AND created_by=? AND public_id=? AND expires_at>UTC_TIMESTAMP(6) FOR UPDATE")
        .bind(a.w).bind(uid).bind(id).fetch_one(&mut *tx).await?;
    let key: i64 = row.try_get("id")?;
    let mut received = row.try_get::<i32, _>("received_bytes")? as usize;
    checked(
        row.try_get::<&str, _>("purpose")? == purpose
            && row.try_get::<i32, _>("size_bytes")? as usize == chunk.size_bytes
            && chunk.offset <= received,
        CONFLICT,
    )?;
    let scope = chunk
        .purpose
        .scope(uid, upload, chunk.size_bytes, chunk.offset);
    if chunk.offset == received {
        let sealed = veriq_assets::seal_upload_chunk(a.w, &scope, &bytes)?;
        query(
            "INSERT INTO veriq_attachment_chunks (upload_id,byte_offset,sealed,created_by,updated_by)
            VALUES(?,?,?,?,?)",
        )
        .bind(key)
        .bind(chunk.offset as i32)
        .bind(sealed)
        .bind(uid)
        .bind(uid)
        .execute(&mut *tx)
        .await?;
        received += bytes.len();
        query("UPDATE veriq_attachment_uploads SET received_bytes=?,updated_by=? WHERE id=?")
            .bind(received as i32)
            .bind(uid)
            .bind(key)
            .execute(&mut *tx)
            .await?;
    } else {
        let sealed: Vec<u8> = query_scalar(
            "SELECT sealed FROM veriq_attachment_chunks WHERE upload_id=? AND byte_offset=?",
        )
        .bind(key)
        .bind(chunk.offset as i32)
        .fetch_one(&mut *tx)
        .await?;
        checked(
            veriq_assets::open_upload_chunk(a.w, &scope, &sealed)? == bytes,
            CONFLICT,
        )?;
    }
    tx.commit().await?;
    Ok(response(
        json!({"uploadId":upload,"receivedBytes":received,"complete":received==chunk.size_bytes}),
    ))
}

#[derive(Deserialize)]
#[serde(untagged)]
pub(super) enum Upload<T> {
    Inline(T),
    Staged(Reference),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Reference {
    name: String,
    #[serde(default, deserialize_with = "required_when_present")]
    media_type: Option<String>,
    upload_id: Uuid,
    sha256: String,
}

impl Reference {
    async fn read<T: DeserializeOwned + Send + 'static>(
        self,
        pool: &MySqlPool,
        a: &Access,
        purpose: Purpose,
    ) -> Result<T> {
        checked(
            !self.upload_id.is_nil()
                && self.sha256.len() == 64
                && self
                    .sha256
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                && self.media_type.is_some() != matches!(purpose, Purpose::Defect),
            INVALID,
        )?;
        let chunks = query(
            "SELECT u.size_bytes,c.byte_offset,c.sealed FROM veriq_attachment_uploads u
            JOIN veriq_attachment_chunks c ON c.upload_id=u.id
            WHERE u.workspace_id=? AND u.created_by=? AND u.public_id=? AND u.purpose=?
              AND u.expires_at>UTC_TIMESTAMP(6) AND u.received_bytes=u.size_bytes
            ORDER BY c.byte_offset",
        )
        .bind(a.w)
        .bind(a.uid)
        .bind(self.upload_id.to_string())
        .bind(purpose.name())
        .fetch_all(pool)
        .await?;
        let size = chunks
            .first()
            .ok_or(MISSING)?
            .try_get::<i32, _>("size_bytes")? as usize;
        let (w, uid) = (a.w, a.uid);
        tokio::task::spawn_blocking(move || {
            let mut bytes = Vec::with_capacity(size);
            for chunk in chunks {
                let offset = bytes.len();
                checked(
                    chunk.try_get::<i32, _>("byte_offset")? as usize == offset,
                    CONFLICT,
                )?;
                let scope = purpose.scope(uid, self.upload_id, size, offset);
                let data = veriq_assets::open_upload_chunk(w, &scope, chunk.try_get("sealed")?)?;
                checked(data.len() == CHUNK.min(size - offset), CONFLICT)?;
                bytes.extend(data);
            }
            checked(
                bytes.len() == size && hex::encode(digest(&bytes)) == self.sha256,
                Fault(409, "ATTACHMENT_DIGEST_MISMATCH"),
            )?;
            let mut file = json!({"name":self.name});
            file["dataBase64"] = Value::String(STANDARD.encode(bytes));
            if let Some(media) = self.media_type {
                file["mediaType"] = Value::String(media);
            }
            serde_json::from_value(file).map_err(|_| INVALID)
        })
        .await
        .map_err(|_| BUSY)?
    }
}

pub(super) async fn resolve<T: DeserializeOwned + Send + 'static>(
    r: &Request<'_>,
    a: &Access,
    purpose: Purpose,
    uploads: Vec<Upload<T>>,
) -> Result<Vec<T>> {
    checked(uploads.len() <= 10, LIMIT)?;
    let pool = r
        .app
        .pools
        .as_ref()
        .map_or(&r.app.pool, |pools| pools.transfer());
    let mut files = Vec::with_capacity(uploads.len());
    let mut seen = std::collections::HashSet::new();
    for item in uploads {
        files.push(match item {
            Upload::Inline(file) => file,
            Upload::Staged(reference) => {
                checked(seen.insert(reference.upload_id), INVALID)?;
                reference.read(pool, a, purpose).await?
            }
        });
    }
    Ok(files)
}

pub(super) async fn expire(pool: &MySqlPool) -> Result<u64> {
    Ok(query("DELETE FROM veriq_attachment_uploads WHERE expires_at<=UTC_TIMESTAMP(6) ORDER BY expires_at,id LIMIT 8")
        .execute(pool).await?.rows_affected())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_aligned_chunks_with_exact_decoded_lengths() {
        let mut chunk = Chunk {
            purpose: Purpose::Assistant,
            size_bytes: MAX_FILE,
            offset: MAX_FILE - CHUNK,
            data_base64: STANDARD.encode(vec![42; CHUNK]),
        };
        assert_eq!(chunk.decode().unwrap().len(), CHUNK);
        chunk.size_bytes += 1;
        assert!(chunk.decode().is_err());
        chunk.size_bytes = MAX_FILE - CHUNK + 2;
        chunk.data_base64 = "AA==".into();
        assert!(chunk.decode().is_err());
        chunk.data_base64 = "AQA=".into();
        assert_eq!(chunk.decode().unwrap(), [1, 0]);
        for invalid in [1, chunk.size_bytes, usize::MAX] {
            chunk.offset = invalid;
            assert!(chunk.decode().is_err());
        }
    }

    #[test]
    fn cannot_combine_inline_and_staged_inputs_or_add_unrecognized_fields() {
        let reference = json!({"name":"file.txt","uploadId":id(),"sha256":"a".repeat(64)});
        type File = Upload<veriq_assets::Attachment>;
        assert!(matches!(
            serde_json::from_value::<File>(reference.clone()),
            Ok(Upload::Staged(_))
        ));
        for field in ["dataBase64", "owner", "extra"] {
            let mut mixed = reference.clone();
            mixed[field] = json!("YQ==");
            assert!(serde_json::from_value::<File>(mixed).is_err());
        }
    }
}
