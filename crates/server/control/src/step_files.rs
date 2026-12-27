//! Immutable workspace upload inputs. Public metadata never includes storage locations.
//! Only the worker holding the active attempt can fetch its pinned parts.
use super::*;
use auth::Access;
use base64::{Engine, engine::general_purpose::STANDARD};
use veriq_assets::execution::files::{MAX_BYTES, PART, metadata};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Upload {
    name: String,
    media_type: String,
    data_base64: String,
}
pub(super) fn scope(id: Uuid, part: usize) -> String {
    format!("step-file:{id}:{part}")
}

impl Upload {
    fn decode(&self) -> Result<Vec<u8>> {
        checked(
            !self.name.is_empty()
                && self.name.trim() == self.name
                && self.name.chars().count() <= 200
                && !matches!(self.name.as_str(), "." | "..")
                && !self.name.contains(['/', '\\', ':'])
                && !self.name.chars().any(char::is_control),
            INVALID,
        )?;
        let (category, kind) = self.media_type.split_once('/').ok_or(INVALID)?;
        checked(
            self.media_type.len() <= 127
                && [category, kind].iter().all(|s| {
                    !s.is_empty()
                        && s.bytes()
                            .all(|c| c.is_ascii_alphanumeric() || b"!#$&^_.+-".contains(&c))
                }),
            INVALID,
        )?;
        checked(self.data_base64.len() <= MAX_BYTES.div_ceil(3) * 4, INVALID)?;
        let bytes = STANDARD.decode(&self.data_base64).map_err(|_| INVALID)?;
        checked((1..=MAX_BYTES).contains(&bytes.len()), INVALID)?;
        Ok(bytes)
    }
}

pub(super) enum Target {
    Step,
    Library,
    Version(Uuid),
}

pub(super) async fn create(
    r: &Request<'_>,
    wid: &str,
    a: &Access,
    target: Target,
) -> Result<Response> {
    checked(a.edit && !a.archived, FORBIDDEN)?;
    checked(r.query.is_empty(), INVALID)?;
    static READERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let _permit = READERS.try_acquire().map_err(|_| BUSY)?;
    let staged = attachment_uploads::Upload::Staged(parse(r.body)?);
    let input: Upload =
        attachment_uploads::resolve(r, a, attachment_uploads::Purpose::StepFile, vec![staged])
            .await?
            .pop()
            .ok_or(INVALID)?;
    let bytes = input.decode()?;
    r.recheck().await?;
    let mut tx = r.app.pool.begin().await?;
    let db = &mut *tx;
    let uid = auth::actor(db, r).await?;
    let current = auth::access(db, uid, wid).await?;
    checked(
        current.w == a.w && uid == a.uid && current.edit && !current.archived,
        FORBIDDEN,
    )?;
    let parent = if let Target::Version(version) = target {
        Some(library::lock_head(db, &current, version).await?)
    } else {
        None
    };
    let id = Uuid::new_v4();
    let pk = query(
        "INSERT INTO veriq_step_files(workspace_id,public_id,filename,media_type,size_bytes,digest,\
            created_by,updated_by) VALUES(?,?,?,?,?,?,?,?)",
    )
    .bind(a.w)
    .bind(id.to_string())
    .bind(input.name)
    .bind(input.media_type)
    .bind(bytes.len() as i32)
    .bind(digest(&bytes))
    .bind(a.uid)
    .bind(a.uid)
    .execute(&mut *db)
    .await?
    .last_insert_id() as i64;
    let (root, revision, origin) = parent.unwrap_or_else(|| {
        (
            pk,
            0,
            if matches!(target, Target::Step) {
                "STEP_FILE"
            } else {
                "LIBRARY"
            }
            .to_owned(),
        )
    });
    query(
        "INSERT INTO veriq_file_versions(workspace_id,file_id,root_id,version_no,origin,created_by,\
            updated_by) VALUES(?,?,?,?,?,?,?)",
    )
    .bind(a.w)
    .bind(pk)
    .bind(root)
    .bind(revision.checked_add(1).ok_or(CONFLICT)?)
    .bind(origin)
    .bind(a.uid)
    .bind(a.uid)
    .execute(&mut *db)
    .await?;
    for (part, data) in bytes.chunks(PART).enumerate() {
        let sealed = veriq_assets::seal_upload_chunk(a.w, &scope(id, part), data)?;
        query("INSERT INTO veriq_step_file_chunks(workspace_id,file_id,part,sealed,created_by,updated_by) \
                VALUES(?,?,?,?,?,?)")
            .bind(a.w).bind(pk).bind(part as i32).bind(sealed).bind(a.uid).bind(a.uid).execute(&mut *db).await?;
    }
    audit(
        db,
        a.w,
        &a.uid.to_string(),
        "step-file.create",
        &id.to_string(),
        r.rid,
    )
    .await?;
    let result = metadata(db, a.w, id).await?;
    tx.commit().await?;
    Ok(response(result))
}

pub(super) async fn history(db: &mut Db, w: i64, rid: &str) -> Result<Response> {
    let run: i64 = query_scalar(
        "SELECT id FROM veriq_runs WHERE workspace_id=? AND public_id=? AND deleted=0",
    )
    .bind(w)
    .bind(rid)
    .fetch_optional(&mut *db)
    .await?
    .ok_or(MISSING)?;
    let records:Vec<Value>=query_scalar("SELECT DISTINCT JSON_EXTRACT(j.payload,'$.stepFiles') FROM veriq_jobs \
            j JOIN veriq_execution_bindings b ON b.workspace_id=j.workspace_id AND b.job_id=j.id WHERE \
            j.workspace_id=? AND j.run_id=? AND JSON_CONTAINS_PATH(j.payload,'one','$.stepFiles') AND \
            j.deleted=0 AND b.deleted=0")
        .bind(w).bind(run).fetch_all(db).await?;
    let mut files = serde_json::Map::new();
    for record in records {
        for (path, version) in record.as_object().ok_or(CONFLICT)? {
            files.insert(path.clone(), version.clone());
        }
    }
    Ok(response(json!({"files":files})))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Read {
    version_id: Uuid,
    part: usize,
}

pub(super) async fn read(db: &mut Db, w: i64, job: i64, body: Value) -> Result<Response> {
    let Read { version_id, part } = serde_json::from_value(body).map_err(|_| INVALID)?;
    checked(
        part < MAX_BYTES.div_ceil(PART) && !version_id.is_nil(),
        INVALID,
    )?;
    let row=query("SELECT j.payload,b.context_hash FROM veriq_jobs j JOIN veriq_execution_bindings b ON \
            b.workspace_id=j.workspace_id AND b.job_id=j.id WHERE j.workspace_id=? AND j.id=? AND j.deleted=0 \
            AND b.deleted=0 FOR SHARE")
        .bind(w).bind(job).fetch_optional(&mut *db).await?.ok_or(FORBIDDEN)?;
    let context: Value = row.try_get("payload")?;
    checked(
        veriq_assets::editor_hash(&context) == row.try_get::<Vec<u8>, _>("context_hash")?,
        CONFLICT,
    )?;
    let version = version_id.to_string();
    let pinned = context["stepFiles"]
        .as_object()
        .and_then(|files| files.values().find(|file| file["versionId"] == version))
        .ok_or(FORBIDDEN)?;
    checked(*pinned == metadata(db, w, version_id).await?, CONFLICT)?;
    let sealed:Vec<u8>=query_scalar("SELECT c.sealed FROM veriq_step_file_chunks c JOIN veriq_step_files f ON \
            f.workspace_id=c.workspace_id AND f.id=c.file_id WHERE f.workspace_id=? AND f.public_id=? AND \
            c.part=? AND c.deleted=0 AND f.deleted=0 FOR SHARE")
        .bind(w).bind(version).bind(part as i32).fetch_optional(db).await?.ok_or(MISSING)?;
    let bytes = veriq_assets::open_upload_chunk(w, &scope(version_id, part), &sealed)?;
    Ok(response(
        json!({"part":part,"dataBase64":STANDARD.encode(bytes)}),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    async fn json_response(res: Response) -> anyhow::Result<Value> {
        Ok(serde_json::from_slice(
            &axum::body::to_bytes(res.into_body(), 65536).await?,
        )?)
    }

    #[tokio::test]
    #[ignore = "requires a migrated disposable VERIQ_TEST_DATABASE_URL"]
    async fn step_file_staging_is_scoped_and_fails_without_writes() -> anyhow::Result<()> {
        let f = run_query::fixture::Fixture::open().await?;
        let app = App {
            signing: None,
            pools: None,
            shutdown: Default::default(),
            inbox_signals: Default::default(),
            exporter: None,
            settings: Default::default(),
            pool: f.pool.clone(),
            store: storage::Store::Local(PathBuf::new()),
            origin: String::new(),
            hashers: Arc::new(tokio::sync::Semaphore::new(1)),
        };
        let token = secret();
        query(
            "INSERT INTO veriq_sessions(account_id,token_hash,expires_at) VALUES(?,?,\
                UTC_TIMESTAMP(6)+INTERVAL 1 HOUR)",
        )
        .bind(f.uid)
        .bind(digest(&token))
        .execute(&f.pool)
        .await?;
        let mut headers = HeaderMap::new();
        headers.insert("authorization", format!("Bearer {token}").parse()?);
        let mut r = Request {
            employee: None,
            app: &app,
            headers: &headers,
            rid: "test",
            query: "",
            method: "POST",
            body: b"",
        };
        let wid: String = query_scalar("SELECT public_id FROM veriq_workspaces WHERE id=?")
            .bind(f.w)
            .fetch_one(&f.pool)
            .await?;
        let upload = id();
        let bytes = vec![42; PART + 1];
        let chunk = serde_json::to_vec(
            &json!({"purpose":"STEP_FILE","sizeBytes":bytes.len(),"offset":0,"dataBase64":STANDARD.encode(&bytes)}),
        )?;
        r.method = "PUT";
        r.body = &chunk;
        attachment_uploads::put(&r, &wid, &upload).await.unwrap();
        let input = json!({
            "name": "sample.txt",
            "mediaType": "text/plain",
            "uploadId": upload,
            "sha256": hex::encode(digest(&bytes))
        });
        for (field, invalid) in [
            ("name", "../sample.txt"),
            ("mediaType", ""),
            ("sha256", &"0".repeat(64)),
            ("other", "invalid"),
        ] {
            let mut wrong = input.clone();
            wrong[field] = json!(invalid);
            let body = serde_json::to_vec(&wrong)?;
            let req = Request {
                method: "POST",
                body: &body,
                employee: None,
                ..r
            };
            assert!(
                auth::authorized(&req, &["workspaces", &wid, "step-files"])
                    .await
                    .is_err()
            );
        }
        let count: i64 = query_scalar("SELECT COUNT(*) FROM veriq_step_files WHERE workspace_id=?")
            .bind(f.w)
            .fetch_one(&f.pool)
            .await?;
        assert_eq!(count, 0);
        let body = serde_json::to_vec(&input)?;
        r.method = "POST";
        r.body = &body;
        let res = auth::authorized(&r, &["workspaces", &wid, "step-files"])
            .await
            .unwrap();
        let file: Value =
            serde_json::from_slice(&axum::body::to_bytes(res.into_body(), 4096).await?)?;
        let version = Uuid::parse_str(file["versionId"].as_str().unwrap())?;
        assert_eq!(file["sha256"], input["sha256"]);
        assert!(file.get("dataBase64").is_none());
        let mut db = f.pool.acquire().await?;
        assert!(metadata(&mut db, 0, version).await.is_err());
        assert!(
            read(&mut db, f.w, 0, json!({"versionId":version,"part":0}))
                .await
                .is_err()
        );
        let (run, job, _) = f.failed(&mut db).await?;
        let resource = query(
            "INSERT INTO veriq_authoring_resources(workspace_id,public_id,resource_key,name,kind,\
                request_id,request_hash,created_by,updated_by)
            VALUES(?,UUID(),'INPUT','Sample','CASE',UUID(),UNHEX(SHA2('file',256)),?,?)",
        )
        .bind(f.w)
        .bind(f.uid)
        .bind(f.uid)
        .execute(&mut *db)
        .await?
        .last_insert_id();
        let draft=query("INSERT INTO veriq_authoring_drafts(workspace_id,resource_id,revision,content,\
                document_hash,created_by,updated_by) VALUES(?,?,1,JSON_OBJECT(),UNHEX(SHA2('file',256)),?,?)")
            .bind(f.w).bind(resource).bind(f.uid).bind(f.uid).execute(&mut *db).await?.last_insert_id();
        let validation=query("INSERT INTO veriq_draft_validations(workspace_id,resource_id,draft_id,\
                compilation_id,candidate_id,source_hash,created_by,updated_by)
            SELECT workspace_id,?,?,compilation_id,UUID(),UNHEX(SHA2('file',256)),?,? FROM veriq_publications \
                WHERE id=?")
            .bind(resource)
            .bind(draft)
            .bind(f
                .uid)
            .bind(f
                .uid)
            .bind(f
                .publication)
            .execute(&mut *db).await?
            .last_insert_id();
        let v = query(
            "INSERT INTO veriq_resource_versions(workspace_id,public_id,resource_id,version_no,\
                validation_id,created_by,updated_by)
            VALUES(?,UUID(),?,1,?,?,?)",
        )
        .bind(f.w)
        .bind(resource)
        .bind(validation)
        .bind(f.uid)
        .bind(f.uid)
        .execute(&mut *db)
        .await?
        .last_insert_id();
        let grant=query("INSERT INTO veriq_asset_versions(workspace_id,public_id,asset_key,revision,kind,title,\
                body,digest,created_by,updated_by)
            VALUES(?,UUID(),'TEST',1,'AUTH_ADAPTER','test',JSON_OBJECT(),UNHEX(SHA2('file',256)),?,?)")
            .bind(f.w).bind(f.uid).bind(f.uid).execute(&mut *db).await?.last_insert_id();
        let slot = format!("step-files/{}", id());
        let payload = json!({"stepFiles":{(slot.clone()):file}});
        query("UPDATE veriq_jobs SET payload=? WHERE id=?")
            .bind(&payload)
            .bind(job)
            .execute(&mut *db)
            .await?;
        query("INSERT INTO veriq_execution_bindings(workspace_id,job_id,case_version,environment_version,\
                adapter_version,credential_version,identity_hash,context_hash,created_by,updated_by)
            VALUES(?,?,?,?,?,?,UNHEX(SHA2('file',256)),?,?,?)")
            .bind(f
                .w)
            .bind(job)
            .bind(v)
            .bind(v)
            .bind(grant)
            .bind(grant)
            .bind(veriq_assets::editor_hash(&payload))
            .bind(f
                .uid)
            .bind(f
                .uid)
            .execute(&mut *db).await?;
        let rid: String = query_scalar("SELECT public_id FROM veriq_runs WHERE id=?")
            .bind(run)
            .fetch_one(&mut *db)
            .await?;
        let history = history(&mut db, f.w, &rid).await.unwrap();
        let report: Value =
            serde_json::from_slice(&axum::body::to_bytes(history.into_body(), 4096).await?)?;
        assert_eq!(report["files"][&slot], file);
        let fragment = read(&mut db, f.w, job, json!({"versionId":version,"part":1}))
            .await
            .unwrap();
        let result: Value =
            serde_json::from_slice(&axum::body::to_bytes(fragment.into_body(), 4096).await?)?;
        assert_eq!(
            result,
            json!({"part":1,"dataBase64":STANDARD.encode(&bytes[PART..])})
        );
        assert!(
            read(&mut db, f.w, job, json!({"versionId":id(),"part":0}))
                .await
                .is_err()
        );
        query("UPDATE veriq_jobs SET payload=JSON_SET(payload,'$.extra',1) WHERE id=?")
            .bind(job)
            .execute(&mut *db)
            .await?;
        assert!(
            read(&mut db, f.w, job, json!({"versionId":version,"part":0}))
                .await
                .is_err()
        );
        let parts: Vec<Vec<u8>> = query_scalar(
            "SELECT sealed FROM veriq_step_file_chunks WHERE workspace_id=? ORDER BY part",
        )
        .bind(f.w)
        .fetch_all(&mut *db)
        .await?;
        assert_eq!(parts.len(), 2);
        for (n, part) in parts.iter().enumerate() {
            assert_eq!(
                &*veriq_assets::open_upload_chunk(f.w, &scope(version, n), part).unwrap(),
                bytes.chunks(PART).nth(n).unwrap()
            );
        }
        let catalog = ["workspaces", &wid, "attachment-library"];
        let old = version.to_string();
        let root = ["workspaces", &wid, "attachment-library", &old];
        let versions = ["workspaces", &wid, "attachment-library", &old, "versions"];
        let mut get = Request {
            method: "GET",
            body: b"",
            employee: None,
            ..r
        };
        for invalid in [
            "size=101",
            "page=0",
            "page=2&page=3",
            "sort=name:desc",
            "source=UNKNOWN",
            "fileType=text,text",
            "unused=invalid",
            "workspaceId=other",
        ] {
            get.query = invalid;
            assert!(auth::authorized(&get, &catalog).await.is_err(), "{invalid}");
        }
        get.query =
            "source=STEP_FILE&fileType=text&q=sample&uploader=example&size=1&sort=sizeBytes:asc";
        let page = json_response(auth::authorized(&get, &catalog).await.unwrap()).await?;
        assert_eq!(page["total"], 1);
        assert_eq!(page["items"][0]["references"], 1);
        get.query = "";
        let content = auth::authorized(
            &get,
            &["workspaces", &wid, "attachment-library", &old, "content"],
        )
        .await
        .unwrap();
        assert_eq!(
            axum::body::to_bytes(content.into_body(), MAX_BYTES)
                .await?
                .as_ref(),
            bytes
        );
        let delete = Request {
            method: "DELETE",
            body: b"",
            employee: None,
            ..r
        };
        assert!(auth::authorized(&delete, &root).await.is_err());
        let doc = json!({
            "kind": "CASE",
            "document": {
                "steps": [{
            "action": "upload",
            "value": [format!("step-files/{old}")]
        }]
            }
        });
        query("UPDATE veriq_authoring_drafts SET content=? WHERE id=?")
            .bind(doc)
            .bind(draft)
            .execute(&mut *db)
            .await?;
        let updated = json_response(auth::authorized(&r, &versions).await.unwrap()).await?;
        let latest = updated["versionId"].as_str().unwrap();
        assert_ne!(latest, old);
        assert!(auth::authorized(&r, &versions).await.is_err());
        let history = json_response(auth::authorized(&get, &versions).await.unwrap()).await?;
        assert_eq!(history["total"], 2);
        assert_eq!(history["items"][0]["id"], latest);
        assert_eq!(history["items"][1]["references"], 2);
        let links = json_response(
            auth::authorized(
                &get,
                &[
                    "workspaces",
                    &wid,
                    "attachment-library",
                    latest,
                    "references",
                ],
            )
            .await
            .unwrap(),
        )
        .await?;
        assert_eq!(links["total"], 2);
        assert_eq!(links["items"][0]["kind"], "CASE");
        assert_eq!(links["items"][0]["revision"], 1);
        assert!(
            auth::authorized(&delete, &["workspaces", &wid, "attachment-library", latest])
                .await
                .is_err()
        );
        let spare = json_response(auth::authorized(&r, &catalog).await.unwrap()).await?;
        let spare_id = spare["versionId"].as_str().unwrap();
        let spare_path = ["workspaces", &wid, "attachment-library", spare_id];
        get.query = "unused=true";
        let unused = json_response(auth::authorized(&get, &catalog).await.unwrap()).await?;
        assert_eq!(unused["total"], 1);
        let wrong = Request {
            method: "DELETE",
            body: b"{}",
            employee: None,
            ..r
        };
        assert!(auth::authorized(&wrong, &spare_path).await.is_err());
        query("UPDATE veriq_memberships SET role='EDITOR' WHERE workspace_id=?")
            .bind(f.w)
            .execute(&mut *db)
            .await?;
        assert!(auth::authorized(&delete, &spare_path).await.is_err());
        query("UPDATE veriq_memberships SET role='OWNER' WHERE workspace_id=?")
            .bind(f.w)
            .execute(&mut *db)
            .await?;
        let retired = json_response(auth::authorized(&delete, &spare_path).await.unwrap()).await?;
        assert_eq!(retired["retired"], true);
        assert!(
            metadata(&mut db, f.w, Uuid::parse_str(spare_id)?)
                .await
                .is_err()
        );
        assert_eq!(metadata(&mut db, f.w, version).await?, file);
        assert_eq!(
            json_response(auth::authorized(&get, &catalog).await.unwrap()).await?["total"],
            0
        );
        Ok(())
    }

    #[test]
    fn rejects_invalid_names_media_and_empty_content() {
        for (name, media, data) in [
            ("../a", "text/plain", "YQ=="),
            ("a", "text/plain\n", "YQ=="),
            ("a", "text/plain", ""),
            ("a", "text/plain", "!!!"),
            (" ", "text/plain", "YQ=="),
        ] {
            assert!(
                Upload {
                    name: name.into(),
                    media_type: media.into(),
                    data_base64: data.into()
                }
                .decode()
                .is_err()
            );
        }
        assert!(parse::<Upload>(
            br#"{"name":"a","mediaType":"text/plain","dataBase64":"YQ==","workspaceId":"other"}"#
        ).is_err());
        assert!(parse::<Read>(br#"{"versionId":"a","part":-1}"#).is_err());
    }
}
