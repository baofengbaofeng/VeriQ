//! Keep the original citation and calculate impact against the selected requirement revision.
//! Direct coverage and inherited evidence have different meanings on the quality dashboard.

use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Prepared {
    request: import::Import,
    anchors: BTreeMap<String, String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Link {
    requirement_id: Uuid,
    publication_id: Uuid,
    anchor: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Owned {
    id: Uuid,
    parent_id: Uuid,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Trace {
    id: Uuid,
    #[serde(default = "first")]
    page: i64,
    #[serde(default = "default_size")]
    size: i64,
    #[serde(default = "first")]
    history_page: i64,
    #[serde(default = "default_size")]
    history_size: i64,
}

fn differences(old: &BTreeMap<String, String>, new: &BTreeMap<String, String>) -> Value {
    let added: Vec<_> = new.keys().filter(|k| !old.contains_key(*k)).collect();
    let removed: Vec<_> = old.keys().filter(|k| !new.contains_key(*k)).collect();
    let changed: Vec<_> = old
        .keys()
        .filter(|k| new.get(*k).is_some_and(|v| v != &old[*k]))
        .collect();
    json!({"added":added,"removed":removed,"changed":changed})
}

/// Bytes stay private until the caller verifies the corresponding manifest entry.
pub struct RequirementSource {
    id: String,
    name: String,
    bytes: Vec<u8>,
    entry: Value,
}

impl RequirementSource {
    pub fn verify(self) -> Result<(String, String, Vec<u8>)> {
        if self.entry["id"] != self.id
            || self.entry["name"] != self.name
            || self.entry["sha256"] != hex::encode(Sha256::digest(&self.bytes))
        {
            return Err(AssetError {
                status: 410,
                code: "EVIDENCE_CORRUPT",
            });
        }
        Ok((self.id, self.name, self.bytes))
    }
}

/// Only the document download may omit the ID to select the first original.
pub async fn requirement_source(
    db: &mut MySqlConnection,
    workspace: i64,
    version: &str,
    source: Option<Uuid>,
) -> Result<RequirementSource> {
    let id = source.map(|v| v.to_string());
    let row = sqlx::query(
        "SELECT s.public_id,s.filename,s.content,s.position_index,JSON_EXTRACT(v.body,'$.sources') AS manifest
         FROM veriq_requirement_sources s JOIN veriq_asset_versions v ON v.id=s.version_id AND \
                v.workspace_id=s.workspace_id
         WHERE s.workspace_id=? AND v.public_id=? AND v.kind='REQUIREMENT' AND v.deleted=0 AND s.deleted=0
         AND (? IS NULL OR s.public_id=?) ORDER BY s.position_index LIMIT 1",
    )
    .bind(workspace).bind(version).bind(&id).bind(&id)
    .fetch_one(db).await?;
    let mut manifest = row
        .try_get::<Option<Value>, _>("manifest")?
        .unwrap_or_default();
    let position = row.try_get::<i32, _>("position_index")?;
    Ok(RequirementSource {
        id: row.try_get("public_id")?,
        name: row.try_get("filename")?,
        bytes: row.try_get("content")?,
        entry: manifest
            .get_mut(position as usize)
            .map(Value::take)
            .unwrap_or_default(),
    })
}

impl Context<'_> {
    pub(super) async fn requirement(&mut self, prepared: Prepared) -> Result<Value> {
        let import::Import {
            key,
            title,
            expected_revision,
            files,
        } = prepared.request;
        let old: Option<Value> = sqlx::query_scalar(
            "SELECT body FROM veriq_asset_versions WHERE workspace_id=?
            AND asset_key=? AND kind='REQUIREMENT' AND revision=?",
        )
        .bind(self.workspace)
        .bind(&key)
        .bind(expected_revision)
        .fetch_optional(&mut *self.tx)
        .await?;
        let previous = match old {
            Some(body) => parse(body["anchors"].clone())?,
            None => BTreeMap::new(),
        };
        let diff = differences(&previous, &prepared.anchors);
        let mut sources = Vec::new();
        let mut bytes = Vec::new();
        for file in &files {
            let data = file.bytes()?;
            sources.push(json!({"id":Uuid::new_v4(),"name":file.name,
                "sha256":hex::encode(Sha256::digest(&data))}));
            bytes.push(data);
        }
        let body = json!({"anchors":prepared.anchors,"sources":sources,"diff":diff});
        let (version, mut response) = self
            .insert(versions::Save {
                key,
                title,
                expected_revision,
                kind: "REQUIREMENT".into(),
                dependencies: vec![],
                body,
            })
            .await?;
        for (index, data) in bytes.into_iter().enumerate() {
            sqlx::query("INSERT INTO veriq_requirement_sources
                (workspace_id,public_id,version_id,position_index,filename,content,created_by,updated_by)
                VALUES (?,?,?,?,?,?,?,?)")
                .bind(self.workspace).bind(sources[index]["id"].as_str().ok_or(INVALID)?).bind(version)
                .bind(index as i32).bind(&files[index].name).bind(data).bind(self.actor).bind(self.actor)
                .execute(&mut *self.tx).await?;
        }
        response["diff"] = diff;
        response["sources"] = Value::Array(sources);
        Ok(response)
    }

    pub(super) async fn download(&mut self, request: Owned, is_source: bool) -> Result<Value> {
        let (name, bytes) = if is_source {
            let (_, name, bytes) = requirement_source(
                self.tx,
                self.workspace,
                &request.parent_id.to_string(),
                Some(request.id),
            )
            .await?
            .verify()?;
            (name, bytes)
        } else {
            self.defect_attachment(request).await?
        };
        Ok(json!({"name":name,"dataBase64":STANDARD.encode(bytes)}))
    }
    async fn defect_attachment(&mut self, request: Owned) -> Result<(String, Vec<u8>)> {
        let query =
            "SELECT s.filename,s.content,r.content_hash FROM veriq_defect_attachments s JOIN veriq_defects d
             ON d.workspace_id=s.workspace_id AND s.defect_id=d.id
             LEFT JOIN veriq_source_receipts r ON r.workspace_id=s.workspace_id AND r.attachment_id=s.id
             WHERE s.workspace_id=? AND s.public_id=? AND d.public_id=? AND s.deleted=0 AND d.deleted=0";
        let (name, bytes, expected): (String, Vec<u8>, Option<Vec<u8>>) = sqlx::query_as(query)
            .bind(self.workspace)
            .bind(request.id.to_string())
            .bind(request.parent_id.to_string())
            .fetch_one(&mut *self.tx)
            .await?;
        if let Some(hash) = expected {
            // Receipts bind captured external evidence to the attachment.
            // Ordinary uploaded attachments only require the download grant.
            if sqlx::query(
                "SELECT id FROM veriq_effective_memberships WHERE workspace_id=? AND account_id=?
                 AND JSON_CONTAINS(permissions,JSON_QUOTE('view_database_evidence')) FOR SHARE",
            )
            .bind(self.workspace)
            .bind(self.actor)
            .fetch_optional(&mut *self.tx)
            .await?
            .is_none()
            {
                return Err(AssetError {
                    status: 403,
                    code: "EVIDENCE_DENIED",
                });
            }
            if Sha256::digest(&bytes).as_slice() != hash.as_slice() {
                return Err(AssetError {
                    status: 410,
                    code: "EVIDENCE_CORRUPT",
                });
            }
        }
        Ok((name, bytes))
    }

    async fn requirement_body(&mut self, id: Uuid) -> Result<(i64, String, i64, Value)> {
        Ok(sqlx::query_as(
            "SELECT id,asset_key,revision,body FROM veriq_asset_versions
            WHERE workspace_id=? AND public_id=? AND deleted=0 AND kind='REQUIREMENT'",
        )
        .bind(self.workspace)
        .bind(id.to_string())
        .fetch_one(&mut *self.tx)
        .await?)
    }

    pub(super) async fn link(&mut self, request: Link) -> Result<Value> {
        let (version, _, _, body) = self.requirement_body(request.requirement_id).await?;
        if !body["anchors"][&request.anchor].is_string() {
            return Err(bad("UNKNOWN_ANCHOR"));
        }
        let publication = self.publication(request.publication_id).await?;
        // Re-linking after removal allocates a new ID, fencing delayed unlink requests.
        let id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO veriq_case_links
            (workspace_id,public_id,version_id,publication_id,anchor,created_by,updated_by)
            VALUES (?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE public_id=IF(deleted=1,?,public_id),
            updated_by=IF(deleted=1,?,updated_by),deleted=0",
        )
        .bind(self.workspace)
        .bind(&id)
        .bind(version)
        .bind(publication)
        .bind(&request.anchor)
        .bind(self.actor)
        .bind(self.actor)
        .bind(&id)
        .bind(self.actor)
        .execute(&mut *self.tx)
        .await?;
        let current: String = sqlx::query_scalar(
            "SELECT public_id FROM veriq_case_links WHERE workspace_id=?
            AND version_id=? AND publication_id=? AND anchor=? FOR SHARE",
        )
        .bind(self.workspace)
        .bind(version)
        .bind(publication)
        .bind(request.anchor)
        .fetch_one(&mut *self.tx)
        .await?;
        Ok(json!({"id":current}))
    }

    pub(super) async fn unlink(&mut self, request: Owned) -> Result<Value> {
        let (version, ..) = self.requirement_body(request.parent_id).await?;
        let update = sqlx::query(
            "UPDATE veriq_case_links SET deleted=1,updated_by=?
            WHERE workspace_id=? AND public_id=? AND version_id=? AND deleted=0",
        )
        .bind(self.actor)
        .bind(self.workspace)
        .bind(request.id.to_string())
        .bind(version)
        .execute(&mut *self.tx)
        .await?;
        if update.rows_affected() != 1 {
            return Err(MISSING);
        }
        Ok(json!({"id":request.id}))
    }

    pub(super) async fn trace(&mut self, request: Trace) -> Result<Value> {
        let offset = Page {
            page: request.page,
            size: request.size,
            q: String::new(),
        }
        .offset()?;
        let history = Page {
            page: request.history_page,
            size: request.history_size,
            q: String::new(),
        }
        .offset()?;
        let (version, key, revision, current) = self.requirement_body(request.id).await?;
        let links=sqlx::query("SELECT l.public_id,l.anchor,v.id AS cited,v.public_id AS source_id,
            JSON_EXTRACT(v.body,CONCAT('$.anchors.',JSON_QUOTE(l.anchor))) AS original,
            p.public_id AS publication,p.id AS pid
            FROM veriq_case_links l JOIN veriq_asset_versions v ON v.workspace_id=l.workspace_id AND v.id=l.version_id
            JOIN veriq_publications p ON p.workspace_id=l.workspace_id AND p.id=l.publication_id
            WHERE l.workspace_id=? AND v.asset_key=? AND v.revision<=? AND l.deleted=0 AND p.deleted=0
            ORDER BY v.revision DESC,l.id LIMIT ? OFFSET ?")
            .bind(self.workspace).bind(key).bind(revision).bind(request.size+1).bind(offset)
            .fetch_all(&mut *self.tx).await?;
        let more = links.len() > request.size as usize;
        let mut items: Vec<Value> = Vec::new();
        let mut first_link = BTreeMap::<i64, usize>::new();
        for link in links.into_iter().take(request.size as usize) {
            let anchor: String = link.try_get("anchor")?;
            let original: Value = link.try_get("original")?;
            let status = if link.try_get::<i64, _>("cited")? == version {
                "DIRECT"
            } else if original == current["anchors"][&anchor] {
                "UNCHANGED"
            } else {
                "RETEST_REQUIRED"
            };
            let pid: i64 = link.try_get("pid")?;
            let (automated, manual) = if let Some(&index) = first_link.get(&pid) {
                let item = &items[index];
                (item["automated"].clone(), item["manual"].clone())
            } else {
                first_link.insert(pid, items.len());
                self.history(pid, request.history_size, history).await?
            };
            let mut item = json!({"id":link.try_get::<String,_>("public_id")?,"anchor":anchor,
                "requirementId":link.try_get::<String,_>("source_id")?,"impact":status,
                "publicationId":link.try_get::<String,_>("publication")?});
            item["automated"] = automated;
            item["manual"] = manual;
            items.push(item);
        }
        Ok(json!({"items":items,"page":request.page,"size":request.size,"hasMore":more}))
    }

    async fn history(&mut self, pid: i64, size: i64, history: i64) -> Result<(Value, Value)> {
        let executions:Vec<Value>=sqlx::query_scalar("SELECT JSON_OBJECT('attemptId',a.public_id,
                'outcome',a.outcome,'evidence',a.evidence,'artifactId',f.public_id,'defectId',d.public_id)
                FROM veriq_jobs j JOIN veriq_attempts a ON a.workspace_id=j.workspace_id AND a.job_id=j.id
                LEFT JOIN veriq_artifacts f ON f.attempt_id=a.id AND f.deleted=0
                LEFT JOIN veriq_defects d ON d.attempt_id=a.id AND d.deleted=0
                WHERE j.workspace_id=? AND j.publication_id=? AND j.debug=0 ORDER BY a.id,f.id,d.id LIMIT ? OFFSET ?")
                .bind(self.workspace).bind(pid).bind(size).bind(history)
                .fetch_all(&mut *self.tx).await?;
        let manual: Vec<Value> = sqlx::query_scalar(
                "SELECT JSON_OBJECT('manualId',m.public_id,
                'outcome',m.outcome,'defectId',d.public_id)
                FROM veriq_manual_tests m LEFT JOIN veriq_defects d ON d.manual_id=m.id AND d.deleted=0
                WHERE m.workspace_id=? AND m.publication_id=? AND m.deleted=0 ORDER BY m.id,d.id LIMIT ? OFFSET ?",
            )
            .bind(self.workspace)
            .bind(pid).bind(size).bind(history)
            .fetch_all(&mut *self.tx)
            .await?;
        Ok((Value::Array(executions), Value::Array(manual)))
    }
}

/// Read a single authorized attachment. Verify any capture receipt before delivery.
pub async fn attachment(
    tx: &mut MySqlConnection,
    workspace: i64,
    actor: i64,
    parent_id: Uuid,
    id: Uuid,
) -> Result<(String, Vec<u8>)> {
    Context {
        tx,
        workspace,
        actor,
    }
    .defect_attachment(Owned { parent_id, id })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manifest_requires_matching_identity_filename_and_content() {
        let bytes = b"original";
        let expected =
            json!({"id":"source","name":"one.md","sha256":hex::encode(Sha256::digest(bytes))});
        let check = |entry| {
            RequirementSource {
                id: "source".into(),
                name: "one.md".into(),
                bytes: bytes.to_vec(),
                entry,
            }
            .verify()
        };
        assert_eq!(check(expected.clone()).unwrap().2, bytes);
        for key in ["id", "name", "sha256"] {
            let mut invalid = expected.clone();
            invalid[key] = json!("other");
            assert_eq!(check(invalid.clone()).unwrap_err().status, 410);
            invalid.as_object_mut().unwrap().remove(key);
            assert_eq!(check(invalid).unwrap_err().status, 410);
        }
        assert_eq!(check(Value::Null).unwrap_err().status, 410);
    }
}
