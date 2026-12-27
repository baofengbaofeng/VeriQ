use super::*;

pub(super) async fn administer(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    p: &[&str],
) -> Result<Response> {
    let w = a.w;
    checked(a.environment, FORBIDDEN)?;
    let actor = a.uid.to_string();
    match (r.method, p) {
        ("POST", []) => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Device {
                #[serde(rename = "engineId")]
                engine_id: Option<String>,
                #[serde(rename = "sharedWithWorkspace", default)]
                shared: bool,
                name: String,
                quota: Option<i32>,
            }
            let Device {
                engine_id,
                name,
                quota,
                shared,
            } = parse(r.body)?;
            let engine = engine_id.as_deref().unwrap_or(ENGINE);
            checked(platform(engine).is_some(), INVALID)?;
            let quota = quota.unwrap_or(1);
            checked(
                !name.trim().is_empty() && name.len() <= 200 && (1..=8).contains(&quota),
                INVALID,
            )?;
            // The entire opaque grant is hashed. Bind redemption to the
            // issuer's membership revision without retaining the plaintext.
            let revision: i64 = query_scalar(
                "SELECT revision FROM veriq_memberships WHERE workspace_id=? AND \
                    account_id=? AND deleted=0 FOR SHARE",
            )
            .bind(w)
            .bind(a.uid)
            .fetch_optional(&mut *db)
            .await?
            .ok_or(FORBIDDEN)?;
            let grant = format!("{revision:016x}{}", &secret()[16..]);
            let did = id();
            let runtime = query(
                "INSERT INTO veriq_runtimes(workspace_id,name,public_id,token_hash,quota,engine,\
                    created_by) VALUES(?,?,?,?,?,?,?)",
            )
            .bind(w)
            .bind(name)
            .bind(&did)
            .bind(digest(&grant))
            .bind(quota)
            .bind(engine)
            .bind(a.uid)
            .execute(&mut *db)
            .await?;
            query("INSERT INTO veriq_device_permissions(workspace_id,runtime_id,owner_id,workspace_access,\
                    member_ids,created_by) VALUES(?,?,?,?,JSON_ARRAY(),?)")
              .bind(w).bind(runtime.last_insert_id()).bind(a.uid).bind(shared).bind(a.uid).execute(&mut *db).await?;
            audit(db, w, &actor, "device.create", &did, r.rid).await?;
            Ok(response(json!({"runtimeId":did,"enrollmentToken":grant})))
        }
        ("GET" | "PUT", [did, "quota"]) => {
            let lock = if r.method == "GET" {
                "FOR SHARE"
            } else {
                "FOR UPDATE"
            };
            let row = query(&format!(
                "SELECT id,quota,revision FROM veriq_runtimes
                 WHERE workspace_id=? AND public_id=? AND deleted=0 {lock}"
            ))
            .bind(w)
            .bind(did)
            .fetch_one(&mut *db)
            .await?;
            let revision: i64 = row.get("revision");
            if r.method == "GET" {
                return Ok(response(
                    json!({"quota":row.get::<i32,_>("quota"),"revision":revision}),
                ));
            }
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields, rename_all = "camelCase")]
            struct Quota {
                quota: i32,
                expected_revision: i64,
            }
            let q: Quota = parse(r.body)?;
            checked((1..=8).contains(&q.quota), INVALID)?;
            checked(q.expected_revision == revision, CONFLICT)?;
            query("UPDATE veriq_runtimes SET quota=?,revision=revision+1,updated_by=? WHERE id=?")
                .bind(q.quota)
                .bind(a.uid)
                .bind(row.get::<i64, _>("id"))
                .execute(&mut *db)
                .await?;
            query("UPDATE veriq_capacity_pools SET ceiling=? WHERE pool_key=?")
                .bind(q.quota)
                .bind(format!("2:{did}"))
                .execute(&mut *db)
                .await?;
            audit(db, w, &actor, "device.quota", did, r.rid).await?;
            Ok(response(json!({"quota":q.quota,"revision":revision+1})))
        }
        ("POST", [did, "revoke"]) => {
            let _: Empty = parse(r.body)?;
            let n=query("UPDATE veriq_runtimes SET deleted=1,epoch=epoch+1 WHERE workspace_id=? AND public_id=? \
                    AND deleted=0").bind(w).bind(did).execute(&mut *db).await?;
            checked(n.rows_affected() == 1, MISSING)?;
            audit(db, w, &actor, "device.revoke", did, r.rid).await?;
            Ok(response(json!({})))
        }
        _ => Err(MISSING),
    }
}
