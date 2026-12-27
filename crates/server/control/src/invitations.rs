//! Workspace invitations. The URL is returned to the issuer only once.
//! The public token is carried in the fragment and never enters server logs.
use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct New {
    email: String,
    role: String,
    #[serde(default)]
    send_email: bool,
}
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Page {
    page: Option<i64>,
    size: Option<i64>,
    role: String,
    q: String,
    status: String,
    sort: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Registration {
    token: String,
    password: String,
    display_name: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Existing {
    token: String,
}
#[derive(Deserialize)]
#[serde(untagged)]
enum Acceptance {
    Register(Registration),
    Join(Existing),
}

pub(super) async fn accept(r: &Request<'_>) -> Result<Response> {
    checked(r.query.is_empty() && r.body.len() <= 8192, INVALID)?;
    let uid = match parse(r.body)? {
        Acceptance::Register(form) => {
            let _permit = r
                .app
                .hashers
                .try_acquire()
                .map_err(|_| Fault(429, "IDENTITY_BUSY"))?;
            veriq_identity::register_invited(
                &r.app.pool,
                &form.token,
                form.password,
                &form.display_name,
            )
            .await?
        }
        Acceptance::Join(form) => {
            checked(
                form.token.len() == 72 && form.token.starts_with("vq_link_"),
                INVALID,
            )?;
            let mut tx = r.app.pool.begin().await?;
            let uid = auth::actor(&mut tx, r).await?;
            let link: i64 = query_scalar(
                "SELECT id FROM veriq_access_links WHERE token_hash=? AND purpose='INVITE'",
            )
            .bind(digest(&form.token))
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(FORBIDDEN)?;
            veriq_identity::accept_for_account(&mut tx, uid, link).await?;
            tx.commit().await?;
            uid
        }
    };
    let mut conn = r.app.pool.acquire().await?;
    Ok(response(employees::employee(&mut conn, uid).await?))
}

async fn list(db: &mut Db, w: i64, args: &str) -> Result<Response> {
    let p: Page = serde_urlencoded::from_str(args).map_err(|_| INVALID)?;
    let page = p.page.unwrap_or(1);
    let size = p.size.unwrap_or(25);
    checked(
        (1..=10000000).contains(&page)
            && (1..=100).contains(&size)
            && p.q.chars().count() <= 254
            && matches!(
                p.status.as_str(),
                "" | "PENDING" | "ACCEPTED" | "REVOKED" | "EXPIRED"
            ),
        INVALID,
    )?;
    let mut seen = std::collections::HashSet::new();
    if !p.role.is_empty() {
        checked(
            p.role
                .split(',')
                .all(|v| matches!(v, "ADMIN" | "EDITOR" | "EXECUTOR" | "VIEWER") && seen.insert(v)),
            INVALID,
        )?;
    }
    let mut order = Vec::new();
    if !p.sort.is_empty() {
        for term in p.sort.split(',') {
            let (name, dir) = term.split_once(':').ok_or(INVALID)?;
            checked(seen.insert(name), INVALID)?;
            let field = match name {
                "createdAt" => "created_at",
                "expiresAt" => "expires_at",
                "role" => "role",
                _ => return Err(INVALID),
            };
            let direction = match dir {
                "asc" => "ASC",
                "desc" => "DESC",
                _ => return Err(INVALID),
            };
            order.push(format!("{field} {direction}"));
        }
    }
    order.push("id DESC".into());
    let order = order.join(",");
    let status = notifications::STATUS;
    // Count and page the same snapshot even when another node redeems a link.
    let rows=query(&format!("WITH candidates AS (
      SELECT l.id,l.public_id,l.email,l.role,l.created_at,l.expires_at,{status} AS state
      FROM veriq_access_links l LEFT JOIN veriq_effective_memberships issuer ON \
            issuer.workspace_id=l.workspace_id AND issuer.account_id=l.created_by
      WHERE l.workspace_id=? AND l.purpose='INVITE' AND LOCATE(LOWER(?),LOWER(l.email))>0 AND (?='' OR \
            FIND_IN_SET(l.role,?)>0)
    ), matching AS (SELECT * FROM candidates WHERE ?='' OR state=?),
    windowed AS (SELECT *, ROW_NUMBER() OVER (ORDER BY {order}) AS position_no FROM matching ORDER BY {order} \
            LIMIT ? OFFSET ?)
    SELECT totals.n,windowed.* FROM (SELECT COUNT(*) AS n FROM matching) totals LEFT JOIN windowed ON TRUE \
            ORDER BY position_no"))
        .bind(w)
        .bind(p
            .q
            .trim())
        .bind(&p
            .role)
        .bind(&p
            .role)
        .bind(&p
            .status)
        .bind(&p
            .status)
        .bind(size)
        .bind((page-1)*size)
        .fetch_all(db).await?;
    let total: i64 = rows.first().ok_or(BUSY)?.try_get("n")?;
    let items:Vec<_>=rows.iter().filter(|row|row.get::<Option<i64>,_>("id").is_some()).map(|row|json!({
        "id":row.get::<String,_>("public_id"),"email":row.get::<String,_>("email"),"role":row.get::<String,_>("role"),
        "status": row.get::<String,_>("state"),
        "createdAt": timestamp(row.get("created_at")),
        "expiresAt": timestamp(row.get("expires_at"))
    })).collect();
    Ok(response(
        json!({"page":page,"size":size,"total":total,"totalPages":(total+size-1)/size,"items":items}),
    ))
}

pub(super) async fn handle(r: &Request<'_>, wid: &str, rest: &[&str]) -> Result<Response> {
    let mut tx = r.app.pool.begin().await?;
    let uid = auth::actor(&mut tx, r).await?;
    if r.method == "POST" {
        query("SELECT id FROM veriq_workspaces WHERE public_id=? AND deleted=0 FOR UPDATE")
            .bind(wid)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or(FORBIDDEN)?;
    }
    let a = auth::access(&mut tx, uid, wid).await?;
    checked(a.members, FORBIDDEN)?;
    if r.method == "GET" && rest.is_empty() {
        let page = list(&mut tx, a.w, r.query).await?;
        tx.commit().await?;
        return Ok(page);
    }
    checked(r.query.is_empty(), INVALID)?;
    match (r.method, rest) {
        ("DELETE", [target]) => {
            checked(r.body.is_empty(), INVALID)?;
            let key = Uuid::parse_str(target).map_err(|_| INVALID)?;
            let changed=query("UPDATE veriq_access_links SET deleted=1,updated_by=?
                WHERE workspace_id=? AND public_id=? AND purpose='INVITE' AND deleted=0 AND consumed_at IS NULL \
                    AND expires_at>UTC_TIMESTAMP(6)")
                .bind(uid).bind(a.w).bind(key.to_string()).execute(&mut *tx).await?;
            checked(changed.rows_affected() == 1, MISSING)?;
            audit(
                &mut tx,
                a.w,
                &uid.to_string(),
                "invitation.revoke",
                target,
                r.rid,
            )
            .await?;
            tx.commit().await?;
            Ok(response(json!({})))
        }
        ("POST", []) => {
            let input: New = parse(r.body)?;
            let email = veriq_identity::email(&input.email)?;
            let link =
                veriq_identity::invite_from_console(&mut tx, a.w, uid, &email, &input.role).await?;
            let id = link["id"].as_str().ok_or(BUSY)?;
            let token = link["token"].as_str().ok_or(BUSY)?;
            let expiry = query_scalar(
                "SELECT expires_at FROM veriq_access_links WHERE workspace_id=? AND public_id=?",
            )
            .bind(a.w)
            .bind(id)
            .fetch_one(&mut *tx)
            .await?;
            audit(
                &mut tx,
                a.w,
                &uid.to_string(),
                "invitation.issue",
                id,
                r.rid,
            )
            .await?;
            tx.commit().await?;
            let url = format!("{}/invitations/accept#token={token}", r.app.origin);
            let delivery = if !input.send_email {
                "NOT_REQUESTED"
            } else if let Ok(Some(relay)) = veriq_delivery::IdentityRelay::configured()
                && relay.invite(&email, &url).await.is_ok()
            {
                "SENT"
            } else {
                "FAILED"
            };
            Ok((
                StatusCode::CREATED,
                Json(json!({
                    "id": id,
                    "invitationUrl": url,
                    "expiresAt": timestamp(expiry),
                    "delivery": delivery
                })),
            )
                .into_response())
        }
        _ => Err(MISSING),
    }
}
