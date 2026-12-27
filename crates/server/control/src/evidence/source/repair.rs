//! Disclose only an operator-approved README at a commit captured on this
//! defect. A mirror alone grants neither repository access nor model input.
use super::*;
use std::collections::BTreeMap;

#[derive(Deserialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Repository {
    kind: String,
    url: String,
    // The operator explicitly approves this exact file for display.
    readme_sha256: String,
}
impl Repository {
    fn approved(&self) -> bool {
        matches!(self.kind.as_str(), "SOURCE" | "KNOWLEDGE")
            && self.readme_sha256.len() == 64
            && object_id(&self.readme_sha256)
            && (10..=512).contains(&self.url.len())
            && reqwest::Url::parse(&self.url).is_ok_and(|url| {
                url.scheme() == "https"
                    && url.username().is_empty()
                    && url.password().is_none()
                    && url.host_str().is_some()
                    && url.query().is_none()
                    && url.fragment().is_none()
                    && url.as_str() == self.url
                    && url.path().len() > 1
            })
    }
}

#[derive(PartialEq)]
struct Approved {
    path: PathBuf,
    commit: String,
    target: String,
    repository: Repository,
}

type Mirrors = BTreeMap<String, Approved>;

async fn mirrors(db: &mut Db, a: &auth::Access, wid: &str, id: &str) -> Result<Mirrors> {
    let mut result = Mirrors::new();
    if !a.workspace || !a.database_view || !a.download {
        return Ok(result);
    }
    let Ok(raw) = std::env::var("VERIQ_EVIDENCE_SOURCES") else {
        return Ok(result);
    };
    let sources: HashMap<String, Source> = serde_json::from_str(&raw).map_err(|_| UNAVAILABLE)?;
    let mut candidates = Vec::new();
    for source in sources.into_values() {
        let (Some(repository), Some(commit)) = (source.repository, source.commit) else {
            continue;
        };
        if source.workspace_id.to_string() != wid
            || source.kind != "GIT"
            || source.events.is_some()
            || !source.path.is_absolute()
            || !label(&source.target)
            || !object_id(&commit)
            || !repository.approved()
        {
            continue;
        }
        candidates.push(Approved {
            path: source.path,
            commit,
            target: source.target,
            repository,
        });
    }
    if candidates.is_empty() {
        return Ok(result);
    }
    let rows:Vec<Value>=query_scalar("SELECT CAST(CONVERT(f.content USING utf8mb4) AS JSON)
        FROM veriq_defects d JOIN veriq_defect_attachments f ON f.workspace_id=d.workspace_id AND f.defect_id=d.id
        JOIN veriq_source_receipts sr ON sr.workspace_id=f.workspace_id AND sr.attachment_id=f.id
        WHERE d.workspace_id=? AND d.public_id=? AND d.deleted=0 AND f.deleted=0 AND sr.deleted=0
        AND OCTET_LENGTH(f.content)<=8192 AND UNHEX(SHA2(f.content,256))=sr.content_hash
        AND JSON_UNQUOTE(JSON_EXTRACT(IF(JSON_VALID(CONVERT(f.content USING utf8mb4)),CONVERT(f.content USING \
            utf8mb4),'{}'),'$.kind'))='GIT'
        ORDER BY f.id DESC LIMIT 32").bind(a.w).bind(id).fetch_all(db).await?;
    for candidate in candidates {
        if rows
            .iter()
            .any(|v| v["commit"] == candidate.commit && v["target"] == candidate.target)
        {
            let key = candidate.repository.kind.clone();
            // Multiple competing pins are ambiguous. Do not pick by hash map order.
            checked(result.insert(key, candidate).is_none(), CONFLICT)?;
        }
    }
    Ok(result)
}

impl Approved {
    async fn read(&self) -> Result<Value> {
        let _permit = READERS
            .try_acquire()
            .map_err(|_| Fault(429, "EVIDENCE_SOURCE_BUSY"))?;
        let path = tokio::fs::canonicalize(&self.path)
            .await
            .map_err(|_| UNAVAILABLE)?;
        checked(path == self.path, UNAVAILABLE)?;
        git(&path, &self.commit, &self.target).await?;
        let bytes = batch(&path, &format!("{}:README.md", self.commit)).await?;
        let header = bytes.iter().position(|b| *b == b'\n').ok_or(UNAVAILABLE)?;
        let body = bytes[header + 1..].strip_suffix(b"\n").ok_or(UNAVAILABLE)?;
        let line = std::str::from_utf8(&bytes[..header]).map_err(|_| UNAVAILABLE)?;
        let hash = line.split(' ').next().ok_or(UNAVAILABLE)?;
        checked(
            object_id(hash)
                && hash.len() == self.commit.len()
                && line == format!("{hash} blob {}", body.len()),
            UNAVAILABLE,
        )?;
        let sha = hex::encode(digest(body));
        checked(sha == self.repository.readme_sha256, FORBIDDEN)?;
        let text = std::str::from_utf8(body).map_err(|_| UNAVAILABLE)?;
        let excerpt: String = text.trim().chars().take(2048).collect();
        checked(
            !excerpt
                .chars()
                .any(|c| c.is_control() && !c.is_whitespace()),
            UNAVAILABLE,
        )?;
        Ok(
            json!({"path":"README.md","kind":self.repository.kind,"sha256":sha,"commit":self.commit,"excerpt":excerpt}),
        )
    }
}

pub(crate) async fn context(
    r: &Request<'_>,
    prior: &auth::Access,
    wid: &str,
    id: &str,
) -> Result<Response> {
    let load = async || {
        let mut tx = r.app.pool.begin().await?;
        let uid = auth::actor(&mut tx, r).await?;
        let a = auth::access(&mut tx, uid, wid).await?;
        checked(a.w == prior.w && uid == prior.uid, FORBIDDEN)?;
        let view = defects::repair(&mut tx, &a, id).await?;
        let pins = mirrors(&mut tx, &a, wid, id).await?;
        tx.commit().await?;
        Result::Ok((view, pins))
    };
    let (view, pins) = load().await?;
    if pins.is_empty() {
        return Ok(response(view));
    }
    let mut evidence = Vec::new();
    for pin in pins.values() {
        // An unavailable or changed mirror must not make the rest of the defect unreadable.
        if let Ok(Ok(item)) =
            tokio::time::timeout(std::time::Duration::from_secs(3), pin.read()).await
        {
            evidence.push(item);
        }
    }
    r.recheck().await?;
    let (mut current, live) = load().await?;
    checked(live == pins, FORBIDDEN)?;
    for item in &evidence {
        let kind = item["kind"].as_str().ok_or(UNAVAILABLE)?;
        let pin = live.get(kind).ok_or(UNAVAILABLE)?;
        let (field, action) = if kind == "SOURCE" {
            ("sourceRepository", "CHECK_SOURCE_REF")
        } else {
            ("knowledgeRepository", "CHECK_KNOWLEDGE_REF")
        };
        current[field] = json!({"url":pin.repository.url,"ref":pin.commit});
        current["suggestedActions"]
            .as_array_mut()
            .ok_or(UNAVAILABLE)?
            .push(json!(action));
    }
    current["repositoryConfigured"] = json!(!evidence.is_empty());
    current["repositoryEvidence"] = json!(evidence);
    Ok(response(current))
}
