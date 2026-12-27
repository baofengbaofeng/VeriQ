//! Privileged HTTP reads for an already activated managed assignment.
//! Credential material and origins stay on the service. A read is reserved
//! before network I/O and never retried on ambiguous dispatch.
use super::*;
use veriq_assets::{HttpPreview, PreparedPreview};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Input {
    request_id: Uuid,
    version_id: Uuid,
    parameters: Value,
    session_epoch: String,
    lease_token: String,
    fencing_token: String,
}
#[derive(PartialEq)]
struct Target {
    workspace: i64,
    wid: String,
    attempt: i64,
    user: i64,
    device: String,
    document: Value,
}
impl Input {
    async fn target(&self, db: &mut Db, r: &Request<'_>, aid: &str) -> Result<Target> {
        let d = device(db, r).await?;
        checked(d.epoch.to_string() == self.session_epoch, CONFLICT)?;
        let a = attempt(db, &d, aid, &self.fencing_token, Some(&self.lease_token)).await?;
        checked(
            active(&a)
                && matches!(a.get::<&str, _>("phase"), "ACTIVATED" | "RUNNING")
                && a.get::<i8, _>("cancel") == 0,
            CONFLICT,
        )?;
        let pk = a.get("id");
        // Withdrawal of this job's delegation is scoped to this read.
        // Only a device-level denial should invalidate the Agent session.
        permitted(db, pk, true).await.map_err(|err| {
            if err.0 == 403 {
                Fault(409, "DATASET_ACCESS_WITHDRAWN")
            } else {
                err
            }
        })?;
        let row=query("SELECT j.payload,j.created_by,b.context_hash,COALESCE(p.script,tr.script) AS script,\
                COALESCE(p.digest,tr.digest) AS digest,w.public_id AS wid,v.public_id AS env
    FROM veriq_jobs j JOIN veriq_execution_bindings b ON b.workspace_id=j.workspace_id AND b.job_id=j.id AND \
                b.deleted=0
    LEFT JOIN veriq_publications p ON p.workspace_id=j.workspace_id AND p.id=j.publication_id AND p.deleted=0 \
                LEFT JOIN veriq_draft_trials tr ON tr.workspace_id=j.workspace_id AND tr.run_id=j.run_id AND \
                j.debug=1 AND j.publication_id IS NULL AND tr.deleted=0
    JOIN veriq_resource_versions v ON v.workspace_id=b.workspace_id AND v.id=b.environment_version AND v.deleted=0
    JOIN veriq_workspaces w ON w.id=j.workspace_id AND w.deleted=0
    WHERE j.workspace_id=? AND j.id=? AND j.deleted=0 FOR SHARE")
      .bind(d.w).bind(a.get::<i64,_>("job_id")).fetch_one(&mut *db).await?;
        let context: Value = row.try_get("payload")?;
        let script: &str = row.try_get("script")?;
        let execution = &context["execution"];
        let wid: String = row.try_get("wid")?;
        let version = self.version_id.to_string();
        checked(
            veriq_assets::editor_hash(&context) == row.get::<Vec<u8>, _>("context_hash")
                && digest(script) == row.get::<Vec<u8>, _>("digest")
                && execution["workspaceId"] == wid
                && execution["environmentVersionId"] == row.get::<String, _>("env")
                && execution["datasetBindings"]
                    .as_object()
                    .is_some_and(|o| o.values().any(|v| v == &version)),
            CONFLICT,
        )?;
        let artifact: Value =
            serde_json::from_str(script.strip_prefix("VERIQ_EDITOR_V1\n").ok_or(CONFLICT)?)
                .map_err(|_| CONFLICT)?;
        let source = &artifact["source"];
        checked(
            source["workspaceId"] == wid && source["sourceHash"] == execution["assetSourceHash"],
            CONFLICT,
        )?;
        let asset = source["assets"]
            .as_array()
            .and_then(|items| {
                items
                    .iter()
                    .find(|item| item["kind"] == "DATASET" && item["versionId"] == version)
            })
            .ok_or(CONFLICT)?;
        let document = &asset["document"];
        checked(
            document["source"]["kind"] == "HTTP"
                && document["source"]["environmentVersionId"] == execution["environmentVersionId"],
            CONFLICT,
        )?;
        Ok(Target {
            workspace: d.w,
            wid,
            user: row.try_get("created_by")?,
            attempt: pk,
            device: d.did,
            document: document.clone(),
        })
    }
    async fn run(self, r: &Request<'_>, aid: &str) -> Result<Response> {
        let mut tx = r.app.pool.begin().await?;
        let target = self.target(&mut tx, r, aid).await?;
        tx.commit().await?;
        let mut client = HttpPreview::bind(
            target.workspace,
            &target.wid,
            target.document.clone(),
            self.parameters.clone(),
        )
        .await?;
        let version = self.version_id.to_string();
        let fingerprint = client.fingerprint(&version)?;
        let mut ticket = None;
        loop {
            let mut tx = r.app.pool.begin().await?;
            checked(self.target(&mut tx, r, aid).await? == target, CONFLICT)?;
            let PreparedPreview::Send(pending) = client.prepare(&mut tx, target.user, None).await?
            else {
                return Err(INVALID);
            };
            if ticket.is_none() {
                let count: i64 = query_scalar(
                    "SELECT COUNT(*) FROM veriq_dataset_reads WHERE workspace_id=? AND attempt_id=?",
                )
                .bind(target.workspace)
                .bind(target.attempt)
                .fetch_one(&mut *tx)
                .await?;
                checked(count < 256, Fault(429, "DATASET_READ_LIMIT"))?;
                let pk = query(
                    "INSERT INTO veriq_dataset_reads(workspace_id,attempt_id,request_key,\
                        dataset_version,policy,input_hash,created_by,updated_by)
         VALUES(?,?,?,?,'LIVE_PER_PHASE',?,?,?)",
                )
                .bind(target.workspace)
                .bind(target.attempt)
                .bind(self.request_id.to_string())
                .bind(&version)
                .bind(&fingerprint)
                .bind(target.user)
                .bind(target.user)
                .execute(&mut *tx)
                .await?
                .last_insert_id();
                ticket = Some(pk);
                audit(
                    &mut tx,
                    target.workspace,
                    &target.device,
                    "dataset.http.reserved",
                    aid,
                    r.rid,
                )
                .await?;
            }
            tx.commit().await?;
            if !client.next(*pending).await? {
                break;
            }
        }
        let mut tx = r.app.pool.begin().await?;
        checked(self.target(&mut tx, r, aid).await? == target, CONFLICT)?;
        client.authorize(&mut tx, target.user).await?;
        let (rows, hash, pages) = client.runtime_rows()?;
        let now: PlainDateTime = query_scalar("SELECT UTC_TIMESTAMP(6)")
            .fetch_one(&mut *tx)
            .await?;
        let changed=query("UPDATE veriq_dataset_reads o JOIN veriq_attempts a ON a.workspace_id=o.workspace_id \
                AND a.id=o.attempt_id
      SET o.response_hash=?,o.row_count=?,o.page_count=?,o.observed_at=?
      WHERE o.id=? AND o.workspace_id=? AND o.observed_at IS NULL AND o.deleted=0 AND a.cancel=0 AND \
                a.expires_at>UTC_TIMESTAMP(6)")
     .bind(hash)
            .bind(rows
         .len() as i32)
            .bind(pages)
            .bind(now)
            .bind(ticket
         .ok_or(CONFLICT)?)
            .bind(target
         .workspace)
            .execute(&mut *tx).await?;
        checked(changed.rows_affected() == 1, CONFLICT)?;
        audit(
            &mut tx,
            target.workspace,
            &target.device,
            "dataset.http.observed",
            aid,
            r.rid,
        )
        .await?;
        tx.commit().await?;
        Ok(response(
            json!({"sourceVersionId":version,"fetchedAt":timestamp(now),"rows":rows}),
        ))
    }
}
pub(super) async fn read(r: &Request<'_>, aid: &str) -> Result<Response> {
    static ACTIVE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(8);
    checked(r.query.is_empty() && r.body.len() <= 65536, INVALID)?;
    let _guard = ACTIVE
        .try_acquire()
        .map_err(|_| Fault(429, "DATASET_BUSY"))?;
    let input: Input = parse(r.body)?;
    tokio::time::timeout(Duration::from_secs(10), input.run(r, aid))
        .await
        .map_err(|_| Fault(504, "DATASET_REQUEST_TIMEOUT"))?
}
