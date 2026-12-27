//! Review a frozen input. Editors cannot enqueue their own publication.
//! Direct administrator submissions still carry an explicit, rechecked decision.
use super::*;
use auth::Access;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Publication {
    #[serde(default = "Uuid::new_v4")]
    request_id: Uuid,
    engine_id: Option<String>,
    title: String,
    source: String,
    timeout_ms: Option<i32>,
    resource_key: Option<String>,
    #[serde(default)]
    dependencies: Vec<Uuid>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Decision {
    request_id: Uuid,
    expected_sha256: String,
    decision: String,
}

fn input(row: &MySqlRow) -> Value {
    json!({
        "title":row.get::<String,_>("title"),"source":row.get::<String,_>("source"),
        "dependencies":row.get::<Value,_>("dependencies"),"timeoutMs":row.get::<i32,_>("timeout_ms"),
        "resourceKey":row.get::<Option<String>,_>("resource_key"),"engineId":row.get::<String,_>("engine")
    })
}

fn fingerprint(w: i64, uid: i64, fields: Value) -> Vec<u8> {
    digest(veriq_crypto::canonical_json(json!([
        "publication/v1",
        w,
        uid,
        fields
    ])))
}

pub(super) async fn submit(db: &mut Db, r: &Request<'_>, a: &Access) -> Result<Response> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct VersionSelection {
        request_id: Uuid,
        case_version_id: Uuid,
        engine_id: Option<String>,
        timeout_ms: Option<i32>,
        resource_key: Option<String>,
    }
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Submission {
        Draft(Publication),
        Version(VersionSelection),
    }
    let data = match parse(r.body)? {
        Submission::Draft(draft) => draft,
        Submission::Version(v) => {
            let version = veriq_assets::dispatch(
                db,
                a.w,
                a.uid,
                "get-version",
                json!({"id":v.case_version_id}),
            )
            .await?;
            checked(version["kind"] == "CASE", INVALID)?;
            Publication {
                request_id: v.request_id,
                engine_id: v.engine_id,
                timeout_ms: v.timeout_ms,
                resource_key: v.resource_key,
                title: version["title"].as_str().ok_or(INVALID)?.to_owned(),
                source: version["body"]["source"]
                    .as_str()
                    .ok_or(INVALID)?
                    .to_owned(),
                dependencies: vec![v.case_version_id],
            }
        }
    };
    let engine = data.engine_id.as_deref().unwrap_or(ENGINE);
    let timeout = data.timeout_ms.unwrap_or(60000);
    checked(
        !data.request_id.is_nil()
            && platform(engine).is_some()
            && (1000..=3600000).contains(&timeout)
            && !data.title.trim().is_empty()
            && data.title.chars().count() <= 200
            && !data.source.trim().is_empty()
            && data.source.len() <= 262144
            && data.dependencies.len() <= 128
            && data
                .resource_key
                .as_ref()
                .is_none_or(|k| !k.trim().is_empty() && k.trim() == k && k.chars().count() <= 200),
        INVALID,
    )?;
    let hash = fingerprint(
        a.w,
        a.uid,
        json!({"title":data.title,"source":data.source,
        "dependencies":data.dependencies,"resourceKey":data.resource_key,"engineId":engine,"timeoutMs":timeout}),
    );
    let key = data.request_id.to_string();
    // The unique public key serializes concurrent retries even on different API nodes.
    // On collision, require the full request identity AND the original input digest.
    let bytes = digest(format!("compilation/v1/{}/{}/{}", a.w, a.uid, key));
    let cid = uuid::Builder::from_random_bytes(bytes[..16].try_into().unwrap())
        .into_uuid()
        .to_string();
    let state = if a.publish {
        "QUEUED"
    } else {
        "PENDING_REVIEW"
    };
    query("INSERT INTO veriq_compilations(workspace_id,public_id,title,source,dependencies,resource_key,\
            timeout_ms,state,engine,created_by)
        VALUES(?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE id=id")
        .bind(a.w).bind(&cid).bind(data.title).bind(data.source).bind(json!(data.dependencies))
        .bind(data.resource_key).bind(timeout).bind(state).bind(engine).bind(a.uid).execute(&mut *db).await?;
    let pk: i64 = query_scalar(
        "SELECT id FROM veriq_compilations WHERE workspace_id=? AND public_id=? AND \
            created_by=? AND deleted=0 FOR UPDATE",
    )
    .bind(a.w)
    .bind(&cid)
    .bind(a.uid)
    .fetch_one(&mut *db)
    .await?;
    let existing = query(
        "SELECT input_hash,request_key,created_by FROM veriq_publication_reviews WHERE \
            workspace_id=? AND compilation_id=? FOR SHARE",
    )
    .bind(a.w)
    .bind(pk)
    .fetch_optional(&mut *db)
    .await?;
    if let Some(old) = existing {
        checked(
            old.get::<Vec<u8>, _>("input_hash") == hash
                && old.get::<String, _>("request_key") == key
                && old.get::<i64, _>("created_by") == a.uid,
            CONFLICT,
        )?;
    } else {
        veriq_assets::validate_dependencies(db, a.w, a.uid, &data.dependencies).await?;
        query("INSERT INTO veriq_publication_reviews(workspace_id,compilation_id,request_key,input_hash,\
                decision,reviewer_id,decision_key,created_by,updated_by)
            VALUES(?,?,?,?,?,?,?,?,?)")
            .bind(a.w).bind(pk).bind(&key).bind(hash).bind(if a.publish {"APPROVED"} else {"PENDING"})
            .bind(a
                .publish
                .then_some(a
                .uid))
            .bind(a
                .publish
                .then_some(&key))
            .bind(a
                .uid)
            .bind(a
                .uid)
            .execute(&mut *db).await?;
        audit(
            db,
            a.w,
            &a.uid.to_string(),
            if a.publish {
                "compile.submit"
            } else {
                "compile.request-review"
            },
            &cid,
            &key,
        )
        .await?;
    }
    Ok((StatusCode::ACCEPTED, Json(json!({"compilationId":cid}))).into_response())
}

pub(super) async fn pending(db: &mut Db, r: &Request<'_>, a: &Access) -> Result<Response> {
    checked(a.publish, FORBIDDEN)?;
    let (page, size) = r.page()?;
    let total: i64 = query_scalar(
        "SELECT COUNT(*) FROM veriq_publication_reviews WHERE workspace_id=? AND \
            decision='PENDING' AND deleted=0",
    )
    .bind(a.w)
    .fetch_one(&mut *db)
    .await?;
    let items:Vec<Value>=query_scalar("SELECT JSON_OBJECT('compilationId',c.public_id,'title',c.title,\
            'authorId',u.public_id,'inputSha256',LOWER(HEX(r.input_hash)))
        FROM veriq_publication_reviews r JOIN veriq_compilations c ON c.workspace_id=r.workspace_id AND \
            c.id=r.compilation_id JOIN veriq_accounts u ON u.id=r.created_by
        WHERE r.workspace_id=? AND r.decision='PENDING' AND r.deleted=0 ORDER BY r.id LIMIT ? OFFSET ?")
        .bind(a.w).bind(size).bind((page-1)*size).fetch_all(db).await?;
    Ok(response(
        json!({"page":page,"size":size,"items":items,"total":total}),
    ))
}

pub(super) async fn detail(db: &mut Db, a: &Access, cid: &str) -> Result<Response> {
    let row=query("SELECT c.*,p.public_id AS publication,p.digest,p.inventory,r.decision,r.input_hash,\
            author.public_id AS author,reviewer.public_id AS reviewer
        FROM veriq_compilations c JOIN veriq_accounts author ON author.id=c.created_by
        LEFT JOIN veriq_publications p ON p.compilation_id=c.id
        LEFT JOIN veriq_publication_reviews r ON r.workspace_id=c.workspace_id AND r.compilation_id=c.id
        LEFT JOIN veriq_accounts reviewer ON reviewer.id=r.reviewer_id
        WHERE c.workspace_id=? AND c.public_id=? AND c.deleted=0").bind(a.w).bind(cid).fetch_one(db).await?;
    let mut body = json!({"state":row.get::<String,_>("state"),"diagnostics":row.get::<Option<String>,_>("diagnostics"),
        "publicationId": row.get::<Option<String>,_>("publication"),
        "sha256":row.get::<Option<Vec<u8>>,_>("digest").map(hex::encode),
        "inventory":row.get::<Option<Value>,_>("inventory"),"decision":row.get::<Option<String>,_>("decision"),
        "inputSha256":row.get::<Option<Vec<u8>>,_>("input_hash").map(hex::encode),
        "authorId":row.get::<String,_>("author"),"reviewerId":row.get::<Option<String>,_>("reviewer")});
    if a.publish || a.uid == row.get::<i64, _>("created_by") {
        for (name, value) in input(&row).as_object().unwrap() {
            body[name] = value.clone();
        }
    }
    Ok(response(body))
}

pub(super) async fn decide(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    cid: &str,
) -> Result<Response> {
    checked(a.publish, FORBIDDEN)?;
    let d: Decision = parse(r.body)?;
    checked(
        !d.request_id.is_nil()
            && matches!(d.decision.as_str(), "APPROVED" | "REJECTED")
            && d.expected_sha256.len() == 64
            && d.expected_sha256
                .bytes()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()),
        INVALID,
    )?;
    let key = d.request_id.to_string();
    let row=query("SELECT c.*,r.input_hash,r.decision,r.reviewer_id,r.decision_key
        FROM veriq_compilations c JOIN veriq_publication_reviews r ON r.workspace_id=c.workspace_id AND \
            r.compilation_id=c.id AND r.created_by=c.created_by
        WHERE c.workspace_id=? AND c.public_id=? AND c.deleted=0 AND r.deleted=0 FOR UPDATE")
        .bind(a.w).bind(cid).fetch_one(&mut *db).await?;
    let author: i64 = row.get("created_by");
    let hash = fingerprint(a.w, author, input(&row));
    checked(
        hash == row.get::<Vec<u8>, _>("input_hash") && hex::encode(hash) == d.expected_sha256,
        CONFLICT,
    )?;
    let decision: String = row.get("decision");
    if decision == "PENDING" {
        checked(row.get::<String, _>("state") == "PENDING_REVIEW", CONFLICT)?;
        let state = if d.decision == "APPROVED" {
            checked(author != a.uid, FORBIDDEN)?;
            checked(query("SELECT m.id FROM veriq_effective_memberships m JOIN veriq_accounts a ON \
                    a.id=m.account_id WHERE m.workspace_id=? AND m.account_id=?
                AND JSON_CONTAINS(m.permissions,JSON_QUOTE('edit')) AND m.deleted=0 AND a.deleted=0 AND NOT \
                    EXISTS(SELECT 1 FROM veriq_account_security sec WHERE sec.account_id=a.id AND \
                    sec.disabled=1 FOR SHARE) FOR SHARE")
                .bind(a.w).bind(author).fetch_optional(&mut *db).await?.is_some(),FORBIDDEN)?;
            "QUEUED"
        } else {
            "REJECTED"
        };
        let pk: i64 = row.get("id");
        query("UPDATE veriq_publication_reviews SET decision=?,reviewer_id=?,decision_key=?,updated_by=? WHERE \
                workspace_id=? AND compilation_id=?")
            .bind(&d.decision).bind(a.uid).bind(&key).bind(a.uid).bind(a.w).bind(pk).execute(&mut *db).await?;
        query("UPDATE veriq_compilations SET state=?,updated_by=? WHERE id=?")
            .bind(state)
            .bind(a.uid)
            .bind(pk)
            .execute(&mut *db)
            .await?;
        audit(
            db,
            a.w,
            &a.uid.to_string(),
            if state == "QUEUED" {
                "compile.approve"
            } else {
                "compile.reject"
            },
            cid,
            &key,
        )
        .await?;
    } else {
        checked(
            decision == d.decision
                && row.get::<Option<i64>, _>("reviewer_id") == Some(a.uid)
                && row.get::<Option<String>, _>("decision_key") == Some(key),
            CONFLICT,
        )?;
    }
    Ok(response(
        json!({"compilationId":cid,"decision":d.decision,"inputSha256":d.expected_sha256}),
    ))
}

/// A compiler lease grants no authority to release altered or unapproved input.
pub(super) async fn verified_digest(
    db: &mut Db,
    current: &MySqlRow,
) -> sqlx::Result<Option<String>> {
    let w = current.get::<i64, _>("workspace_id");
    let uid = current.get::<i64, _>("created_by");
    let approved: Option<Vec<u8>> = query_scalar(
        "SELECT r.input_hash FROM veriq_publication_reviews r
        JOIN veriq_effective_memberships m ON m.workspace_id=r.workspace_id AND m.account_id=r.reviewer_id
        JOIN veriq_accounts a ON a.id=r.reviewer_id
        WHERE r.workspace_id=? AND r.compilation_id=? AND r.created_by=? AND r.decision='APPROVED'
        AND JSON_CONTAINS(m.permissions,JSON_QUOTE('publish')) AND m.deleted=0 AND a.deleted=0 AND NOT \
                EXISTS(SELECT 1 FROM veriq_account_security sec WHERE sec.account_id=a.id AND sec.disabled=1 \
                FOR SHARE) AND r.deleted=0 FOR SHARE",
    )
    .bind(w)
    .bind(current.get::<i64, _>("id"))
    .bind(uid)
    .fetch_optional(db)
    .await?;
    Ok(approved
        .filter(|hash| *hash == fingerprint(w, uid, input(current)))
        .map(hex::encode))
}
