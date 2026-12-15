//! Original environment editor endpoints. Reuse the encrypted asset vault and
//! its version sequence. Only the public summaries are selected here.
use super::*;
use auth::Access;
use std::collections::{BTreeMap, BTreeSet};

const ADAPTER: &str = "AUTH_ADAPTER";
const CREDENTIAL: &str = "CREDENTIAL";
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
struct Filter {
    page: Option<i64>,
    size: Option<i64>,
    q: String,
    sort: String,
    version_id: Option<Uuid>,
    revoked: Option<bool>,
    kind: Option<String>,
    identity_id: Option<String>,
    secret_ref: Option<String>,
    distinct_ref: Option<bool>,
}
fn fault(e: veriq_assets::AssetError) -> Fault {
    match e.code {
        "SCHEMA_UNAVAILABLE" => BUSY,
        "INVALID_ASSET_INPUT" => INVALID,
        _ => e.into(),
    }
}
impl Filter {
    fn options(&self, adapter: bool) -> Result<(i64, i64, String)> {
        let page = self.page.unwrap_or(1);
        let size = self.size.unwrap_or(25);
        checked(
            (1..=1000000).contains(&page) && (1..=100).contains(&size) && self.q.len() <= 512,
            INVALID,
        )?;
        checked(
            if adapter {
                self.secret_ref.is_none()
                    && self.identity_id.is_none()
                    && self.distinct_ref.is_none()
                    && self
                        .kind
                        .as_deref()
                        .is_none_or(|k| matches!(k, "HTTP_BEARER" | "HTTP_SESSION" | "BROWSER_SSO"))
            } else {
                self.kind.is_none()
                    && self.secret_ref.as_deref().is_none_or(resources::valid_key)
                    && self
                        .identity_id
                        .as_ref()
                        .is_none_or(|id| !id.trim().is_empty() && id.chars().count() <= 100)
            },
            INVALID,
        )?;
        let mut used = BTreeSet::new();
        let mut order = vec![];
        if !self.sort.is_empty() {
            for term in self.sort.split(',') {
                let (field, direction) = term.split_once(':').ok_or(INVALID)?;
                checked(used.insert(field), INVALID)?;
                let key = match field {
                    "revoked" => "deleted",
                    "createdAt" => "created_at",
                    "kind" if adapter => "adapter_kind",
                    _ => return Err(INVALID),
                };
                let dir = match direction {
                    "asc" => "ASC",
                    "desc" => "DESC",
                    _ => return Err(INVALID),
                };
                order.push(format!("{key} {dir}"));
            }
        }
        if !used.contains("createdAt") {
            order.push("created_at DESC".into())
        }
        order.push("id DESC".into());
        Ok((page, size, order.join(",")))
    }
}
fn project(row: &MySqlRow, wid: &str, adapter: bool) -> Result<Value> {
    let public: &str = row.try_get("public_id")?;
    let revoked: bool = row.try_get("deleted")?;
    let body: Value = row.try_get("body")?;
    if adapter {
        Ok(
            json!({"workspaceId":wid,"versionId":public,"contentHash":hex::encode(veriq_assets::editor_hash(&body)),"configuration":body,"revoked":revoked}),
        )
    } else {
        Ok(
            json!({"secretRef":row.try_get::<String,_>("asset_key")?,"versionId":public,"allowedIdentityIds":body["allowedIdentities"],"revoked":revoked,"createdAt":timestamp(row.try_get("created_at")?)}),
        )
    }
}
async fn list(db: &mut Db, w: i64, wid: &str, adapter: bool, f: Filter) -> Result<Response> {
    let (page, size, order) = f.options(adapter)?;
    let vid = f.version_id.map(|id| id.to_string());
    let rows=query(&format!("WITH matches AS (
        SELECT id,asset_key,public_id,created_at,deleted,body,body->>'$.kind' AS adapter_kind,
        ROW_NUMBER() OVER(PARTITION BY asset_key ORDER BY revision DESC) AS rn FROM asset_versions
        WHERE workspace_id=? AND kind=? AND (? IS NULL OR deleted=?) AND (? IS NULL OR public_id=?)
        AND (? IS NULL OR asset_key=?) AND (? IS NULL OR body->>'$.kind'=?)
        AND (? IS NULL OR JSON_CONTAINS(body,JSON_QUOTE(?),'$.allowedIdentities'))
        AND LOCATE(LOWER(?),LOWER(CONCAT_WS(' ',asset_key,public_id,body->>'$.kind',body->>'$.allowedIdentities')))>0),
        filtered AS (SELECT * FROM matches WHERE ?=0 OR rn=1),
        chosen AS (SELECT *,ROW_NUMBER() OVER(ORDER BY {order}) AS pos FROM filtered ORDER BY {order} LIMIT ? OFFSET ?)
        SELECT totals.n,h.* FROM (SELECT COUNT(*) AS n FROM filtered) totals LEFT JOIN chosen h ON TRUE ORDER BY h.pos"))
        .bind(w).bind(if adapter{ADAPTER}else{CREDENTIAL}).bind(f.revoked).bind(f.revoked).bind(&vid).bind(&vid)
        .bind(&f.secret_ref).bind(&f.secret_ref).bind(&f.kind).bind(&f.kind).bind(&f.identity_id).bind(&f.identity_id)
        .bind(f.q.trim()).bind(f.distinct_ref.unwrap_or(false)).bind(size).bind((page-1)*size).fetch_all(db).await?;
    let total: i64 = rows.first().ok_or(BUSY)?.try_get("n")?;
    let mut items = vec![];
    for row in rows {
        if row.try_get::<Option<i64>, _>("id")?.is_some() {
            items.push(project(&row, wid, adapter)?)
        }
    }
    Ok(response(
        json!({"page":page,"size":size,"total":total,"totalPages":(total+size-1)/size,"items":items}),
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Adapter {
    configuration: Value,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Secret {
    #[serde(default, deserialize_with = "required_when_present")]
    secret_ref: Option<String>,
    value: Value,
    allowed_identity_ids: Vec<String>,
}
async fn rotate(db: &mut Db, a: &Access, input: Secret, path: Option<&str>) -> Result<String> {
    checked(input.secret_ref.is_some() != path.is_some(), INVALID)?;
    let key = path.or(input.secret_ref.as_deref()).ok_or(INVALID)?;
    checked(
        resources::valid_key(key)
            && input.allowed_identity_ids.len() <= 100
            && input
                .allowed_identity_ids
                .iter()
                .collect::<BTreeSet<_>>()
                .len()
                == input.allowed_identity_ids.len(),
        INVALID,
    )?;
    let rev = if path.is_some() {
        query_scalar::<_,i64>("SELECT revision FROM asset_versions WHERE workspace_id=? AND asset_key=? AND kind='CREDENTIAL' ORDER BY revision DESC LIMIT 1 FOR UPDATE").bind(a.w).bind(key).fetch_one(&mut *db).await?
    } else {
        0
    };
    let data=veriq_assets::dispatch(db,a.w,a.uid,"rotate-credential",json!({"key":key,"title":key,"expectedRevision":rev,"allowedIdentities":input.allowed_identity_ids,"secret":input.value})).await.map_err(fault)?;
    Ok(data["id"].as_str().ok_or(BUSY)?.to_owned())
}
pub(super) async fn handle(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    wid: &str,
    route: &str,
    tail: &[&str],
) -> Result<Response> {
    checked(a.environment, FORBIDDEN)?;
    let adapter = route == "auth-adapters";
    if r.method == "GET" && tail.is_empty() {
        return list(
            db,
            a.w,
            wid,
            adapter,
            serde_urlencoded::from_str(r.query).map_err(|_| INVALID)?,
        )
        .await;
    }
    checked(r.method == "POST", MISSING)?;
    checked(a.edit, FORBIDDEN)?;
    checked(r.query.is_empty() && r.body.len() <= 65536, INVALID)?;
    let (public, action, created) = match (adapter, tail) {
        (true, []) => {
            let Adapter { configuration } = parse(r.body)?;
            veriq_assets::validate_adapter(&configuration).map_err(fault)?;
            let public = id();
            let hash = digest(veriq_crypto::canonical_json(
                json!({"kind":ADAPTER,"body":configuration,"dependencies":[]}),
            ));
            query("INSERT INTO asset_versions(workspace_id,public_id,asset_key,title,kind,revision,body,digest,created_by,updated_by) VALUES(?,?,?,?,?,1,?,?,?,?)")
            .bind(a.w).bind(&public).bind(format!("adapter_{public}")).bind(configuration["kind"].as_str().ok_or(INVALID)?).bind(ADAPTER).bind(&configuration).bind(hash).bind(a.uid).bind(a.uid).execute(&mut *db).await?;
            (public, "adapter.create", true)
        }
        (false, []) => (
            rotate(db, a, parse(r.body)?, None).await?,
            "credential.create",
            true,
        ),
        (false, [key, "versions"]) => (
            rotate(db, a, parse(r.body)?, Some(key)).await?,
            "credential.rotate",
            true,
        ),
        (true, [vid, "revoke"]) | (false, [_, "versions", vid, "revoke"]) => {
            checked(parse::<Value>(r.body)? == json!({}), INVALID)?;
            let public = Uuid::parse_str(vid).map_err(|_| INVALID)?.to_string();
            let key = if adapter { None } else { Some(tail[0]) };
            let result=query("UPDATE asset_versions SET deleted=1,updated_by=? WHERE workspace_id=? AND public_id=? AND kind=? AND (? IS NULL OR asset_key=?) AND deleted=0")
            .bind(a.uid).bind(a.w).bind(&public).bind(if adapter{ADAPTER}else{CREDENTIAL}).bind(key).bind(key).execute(&mut *db).await?;
            checked(result.rows_affected() == 1, MISSING)?;
            (
                public,
                if adapter {
                    "adapter.revoke"
                } else {
                    "credential.revoke"
                },
                false,
            )
        }
        _ => return Err(MISSING),
    };
    let row=query("SELECT asset_key,public_id,body,deleted,created_at FROM asset_versions WHERE workspace_id=? AND public_id=? FOR SHARE").bind(a.w).bind(&public).fetch_one(&mut *db).await?;
    audit(db, a.w, &a.uid.to_string(), action, &public, r.rid).await?;
    let mut result = response(project(&row, wid, adapter)?);
    if created {
        *result.status_mut() = StatusCode::CREATED
    }
    Ok(result)
}

// Resolve public configuration only. Secret material stays in the credential
// vault and is unavailable to the compiler, editor and artifact reader.
pub(crate) async fn pins(
    db: &mut Db,
    w: i64,
    wid: &str,
    content: &Value,
    editing: bool,
) -> Result<Vec<Value>> {
    if content["kind"] != "ENVIRONMENT" {
        return Ok(vec![]);
    }
    let doc = &content["document"];
    let mut ids = BTreeSet::new();
    let roles: Vec<_> = doc["roles"]
        .as_array()
        .ok_or(INVALID)?
        .iter()
        .chain(doc.get("fixtureIdentity"))
        .collect();
    checked(roles.len() <= 100, INVALID)?;
    let used = |v: &str| !editing || v != "00000000-0000-4000-8000-000000000000";
    for role in &roles {
        for key in ["authAdapterVersionId", "secretVersionId"] {
            let id = role[key].as_str().ok_or(INVALID)?;
            if used(id) {
                ids.insert(id);
            }
        }
    }
    let mut resolved = BTreeMap::new();
    if !ids.is_empty() {
        let rows=query("SELECT public_id,asset_key,kind,body FROM asset_versions
            WHERE workspace_id=? AND public_id IN (SELECT vid FROM JSON_TABLE(?,'$[*]' COLUMNS(vid VARCHAR(45) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs PATH '$')) AS versions)
            AND kind IN ('AUTH_ADAPTER','CREDENTIAL') AND deleted=0 ORDER BY public_id FOR SHARE")
            .bind(w).bind(json!(ids)).fetch_all(db).await?;
        for row in rows {
            resolved.insert(row.try_get::<String, _>("public_id")?, row);
        }
    }
    let mut adapters = BTreeMap::new();
    for role in roles {
        let adapter = role["authAdapterVersionId"].as_str().ok_or(INVALID)?;
        if used(adapter) {
            let row = resolved.get(adapter).ok_or(INVALID)?;
            checked(row.try_get::<&str, _>("kind")? == ADAPTER, INVALID)?;
            let configuration: Value = row.try_get("body")?;
            adapters.insert(adapter,json!({"workspaceId":wid,"versionId":adapter,"contentHash":hex::encode(veriq_assets::editor_hash(&configuration)),"configuration":configuration}));
        }
        let secret = role["secretVersionId"].as_str().ok_or(INVALID)?;
        if used(secret) {
            let row = resolved.get(secret).ok_or(INVALID)?;
            checked(
                row.try_get::<&str, _>("kind")? == CREDENTIAL
                    && role["secretRef"] == row.try_get::<&str, _>("asset_key")?,
                INVALID,
            )?;
            let body: Value = row.try_get("body")?;
            let permitted = body["allowedIdentities"].as_array().ok_or(INVALID)?;
            checked(
                !permitted.is_empty()
                    && role["allowedIdentityIds"].as_array().is_none_or(|ids| {
                        !ids.is_empty() && ids.iter().all(|v| permitted.contains(v))
                    }),
                INVALID,
            )?;
        }
    }
    Ok(adapters.into_values().collect())
}
