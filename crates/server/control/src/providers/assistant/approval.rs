//! A model can describe an edit. Only the initiating employee can commit it.
//! Validate documents before taking SQL locks, then compare the exact proposal again.
use super::*;
use std::collections::BTreeSet;

pub(super) const GUIDE: &str = "Return only the visible answer. For an explicit draft request only, you may \
        instead return a JSON object with reply and proposal. Set proposal.type to SAVE_RESOURCE_DRAFT, include \
        resource {kind,key,name,content} where key must use uppercase ASCII letters, digits, underscores, dots \
        or hyphens and content is a complete VeriQ resource draft. For an edit include resourceId and revision \
        together. For a batch use SAVE_RESOURCE_DRAFTS with 2 to 5 single drafts in items. Never invent \
        references. All drafts require human review. For an explicit execution-plan request you may also \
        propose SAVE_PLAN with plan {name,suiteVersionId,environmentVersionId,browsers,runtimeIds,roleKeys,\
        variables,overlapPolicy,maxCaseRetries}, SAVE_PLAN with planId and plan {name,revision} to rename, or \
        TRIGGER_PLAN with planId and planRevision. Use only supplied identifiers. Do not include receipts or \
        previous values. Nothing is executed until the employee confirms.";
const COLLISION: Fault = Fault(409, "IDEMPOTENCY_CONFLICT");
const STALE: Fault = Fault(409, "AGENT_PROPOSAL_SUPERSEDED");
pub(super) fn draft_phrase(text: &str) -> bool {
    matches!(
        text.trim()
            .trim_end_matches(['.', '!', '。', '！'])
            .to_ascii_lowercase()
            .as_str(),
        "confirm"
            | "confirm action"
            | "confirm save"
            | "confirm draft"
            | "确认"
            | "确认操作"
            | "确认保存"
            | "确认保存草稿"
    )
}

fn matches_phrase(text: &str, action: &str) -> bool {
    let normalized = text
        .trim()
        .trim_end_matches(['.', '!', '。', '！'])
        .to_ascii_lowercase();
    match normalized.as_str() {
        "confirm" | "confirm action" | "确认" | "确认操作" => true,
        "confirm plan" => action == "SAVE_PLAN",
        "confirm run" | "确认执行" | "确认运行" => action == "TRIGGER_PLAN",
        "confirm save" | "确认保存" => {
            action == "SAVE_PLAN" || action.starts_with("SAVE_RESOURCE_DRAFT")
        }
        _ => draft_phrase(text) && action.starts_with("SAVE_RESOURCE_DRAFT"),
    }
}
pub(super) fn action_phrase(text: &str) -> bool {
    ["SAVE_PLAN", "TRIGGER_PLAN", "SAVE_RESOURCE_DRAFT"]
        .iter()
        .any(|kind| matches_phrase(text, kind))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Output {
    reply: String,
    proposal: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Item {
    #[serde(rename = "type")]
    action: String,
    resource: Document,
    #[serde(default, deserialize_with = "required_when_present")]
    resource_id: Option<Uuid>,
    #[serde(default, deserialize_with = "required_when_present")]
    revision: Option<i64>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Document {
    kind: String,
    key: String,
    name: String,
    content: Value,
}

struct Write {
    target: Option<String>,
    revision: i64,
    kind: String,
    key: String,
    name: String,
    submission: resources::Submission,
}

async fn prepare(proposal: &Value) -> Result<Vec<Write>> {
    let items = match proposal["type"].as_str() {
        Some("SAVE_RESOURCE_DRAFT") => std::slice::from_ref(proposal),
        Some("SAVE_RESOURCE_DRAFTS") => {
            let entries = proposal["items"].as_array().ok_or(INVALID)?;
            checked(
                proposal.as_object().is_some_and(|o| o.len() == 2)
                    && (2..=5).contains(&entries.len()),
                INVALID,
            )?;
            entries.as_slice()
        }
        _ => return Err(INVALID),
    };
    let mut keys = BTreeSet::new();
    let mut ids = BTreeSet::new();
    let mut result = Vec::new();
    for entry in items {
        let Item {
            action,
            resource,
            resource_id,
            revision,
        } = serde_json::from_value(entry.clone()).map_err(|_| INVALID)?;
        let Document {
            kind,
            key,
            name,
            content,
        } = resource;
        checked(
            action == "SAVE_RESOURCE_DRAFT"
                && matches!(
                    kind.as_str(),
                    "CASE" | "SUITE" | "DATASET" | "ELEMENT_CATALOG" | "ASSERTION" | "FLOW"
                )
                && content["kind"] == kind
                && resources::valid_key(&key)
                && keys.insert(key.clone())
                && !name.trim().is_empty()
                && name.chars().count() <= 160
                && !name.chars().any(char::is_control)
                && (kind != "CASE" || content["document"]["caseKey"] == key),
            INVALID,
        )?;
        let (target, revision, new) = match (resource_id, revision) {
            (Some(id), Some(n))
                if !id.is_nil() && ids.insert(id) && (1..9_007_199_254_740_991).contains(&n) =>
            {
                (Some(id.to_string()), n, None)
            }
            (None, None) => (None, 0, Some((key.clone(), name.clone()))),
            _ => return Err(INVALID),
        };
        // There is no version picker on this submission. Never resolve model-invented dependency IDs.
        checked(
            resources::snapshot::references(&content, true)?.is_empty(),
            INVALID,
        )?;
        let submission = resources::reviewed(kind.clone(), content, new, revision).await?;
        result.push(Write {
            target,
            revision,
            kind,
            key,
            name,
            submission,
        });
    }
    Ok(result)
}

pub(super) async fn extract(text: &str, secret: &str) -> Result<Option<(String, Value)>> {
    if !text.trim_start().starts_with('{') {
        return Ok(None);
    }
    let Ok(mut raw) = serde_json::from_str::<Value>(text) else {
        checked(!text.contains("\"proposal\""), INVALID)?;
        return Ok(None);
    };
    if raw.get("proposal").is_none() {
        return Ok(None);
    }
    let before = raw.clone();
    context::sanitize(&mut raw, secret);
    checked(
        before == raw && !text.contains("[WITHHELD]"),
        Fault(422, "AI_OUTPUT_PROTECTED"),
    )?;
    checked(text.len() <= 65536, INVALID)?;
    let output: Output = serde_json::from_value(raw).map_err(|_| INVALID)?;
    if !crate::console_plans::plan_proposal(&output.proposal) {
        prepare(&output.proposal).await?;
    }
    Ok(Some((output.reply, output.proposal)))
}

async fn apply(db: &mut Db, a: &Access, wid: &str, rid: &str, batch: Vec<Write>) -> Result<Value> {
    // Acquire resource locks in stable key order but preserve the order of the review card.
    let mut ordered: Vec<_> = batch.into_iter().enumerate().collect();
    ordered.sort_by(|(_, a), (_, b)| a.key.cmp(&b.key));
    let mut receipts = vec![Value::Null; ordered.len()];
    for (i, item) in ordered {
        if let Some(target) = &item.target {
            let row = resources::locked(db, a, target).await?;
            checked(
                row.get::<String, _>("name") == item.name
                    && row.get::<String, _>("resource_key") == item.key
                    && row.get::<String, _>("kind") == item.kind,
                STALE,
            )?;
        }
        let resource =
            resources::apply(db, a, wid, rid, item.target.as_deref(), item.submission).await?;
        receipts[i] = json!({
            "type": "SAVE_RESOURCE_DRAFT",
            "kind": item.kind,
            "resourceId": resource,
            "revision": item.revision+1
        });
    }
    Ok(if receipts.len() == 1 {
        receipts.remove(0)
    } else {
        json!({"type":"SAVE_RESOURCE_DRAFTS","items":receipts})
    })
}

pub(super) async fn confirm(
    r: &Request<'_>,
    a: &Access,
    wid: &str,
    sid: &str,
    tid: &str,
    phrase: Option<(String, Vec<u8>, String)>,
) -> Result<Response> {
    checked(a.edit, FORBIDDEN)?;
    let (w, u) = (a.w, a.uid);
    let mut tx = r.app.pool.begin().await?;
    verify(&mut tx, r, a, wid, false).await?;
    let c: i64 = owned(&mut tx, a, sid, false).await?.get("id");
    let preview = turns::detail(&mut tx, w, u, c, tid).await?;
    tx.commit().await?;
    checked(
        preview["status"] == "COMPLETED" && preview["proposal"].is_object(),
        Fault(409, "AGENT_CONFIRM_TARGET_REQUIRED"),
    )?;
    let hash = digest(veriq_crypto::canonical_json(preview["proposal"].clone()));
    let plan = crate::console_plans::plan_proposal(&preview["proposal"]);
    if let Some((_, _, text)) = &phrase {
        checked(
            matches_phrase(text, preview["proposal"]["type"].as_str().ok_or(INVALID)?),
            Fault(422, "AGENT_CONFIRM_TARGET_REQUIRED"),
        )?;
    }
    let phrase = phrase.map(|(key, body, _)| (key, body));
    let batch = if !plan && preview.get("receipt").is_none() {
        prepare(&preview["proposal"]).await?
    } else {
        Vec::new()
    };
    r.recheck().await?;
    let mut tx = r.app.pool.begin().await?;
    let uid = auth::actor(&mut tx, r).await?;
    let current = auth::access(&mut tx, uid, wid).await?;
    checked(uid == u && current.w == w && current.edit, FORBIDDEN)?;
    let session = owned(&mut tx, &current, sid, true).await?;
    checked(
        session.get::<i64, _>("id") == c && session.get::<i8, _>("archived") == 0,
        Fault(409, "AGENT_SESSION_ARCHIVED"),
    )?;
    let row=query("SELECT id,routing,provider_id,provider_revision,settings_revision FROM veriq_assistant_turns
        WHERE workspace_id=? AND conversation_id=? AND public_id=? AND created_by=? AND state='COMPLETED' AND \
            deleted=0 FOR UPDATE")
        .bind(w).bind(c).bind(tid).bind(u).fetch_one(&mut *tx).await?;
    let pk: i64 = row.get("id");
    let routing: Value = row.try_get("routing")?;
    checked(routing["proposal"] == preview["proposal"], STALE)?;
    if let Some((key, body)) = &phrase {
        checked(
            query("SELECT id FROM veriq_assistant_turns WHERE conversation_id=? AND request_key=?")
                .bind(c)
                .bind(key)
                .fetch_optional(&mut *tx)
                .await?
                .is_none(),
            COLLISION,
        )?;
        if let Some(other) = query(
            "SELECT turn_id,request_hash FROM veriq_assistant_approvals WHERE \
                conversation_id=? AND request_key=?",
        )
        .bind(c)
        .bind(key)
        .fetch_optional(&mut *tx)
        .await?
        {
            checked(
                other.get::<i64, _>("turn_id") == pk
                    && other.get::<Vec<u8>, _>("request_hash") == *body,
                COLLISION,
            )?;
        }
    }
    let existing = query(
        "SELECT proposal_hash FROM veriq_assistant_approvals WHERE workspace_id=? AND turn_id=? \
            AND conversation_id=? AND created_by=? AND deleted=0 FOR UPDATE",
    )
    .bind(w)
    .bind(pk)
    .bind(c)
    .bind(u)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(record) = existing {
        checked(record.get::<Vec<u8>, _>("proposal_hash") == hash, STALE)?;
    } else {
        checked(plan || !batch.is_empty(), STALE)?;
        let last:i64=query_scalar("SELECT id FROM veriq_assistant_turns WHERE workspace_id=? AND \
                conversation_id=? AND deleted=0 AND routing->'$.taskId' IS NULL ORDER BY id DESC LIMIT 1")
            .bind(w).bind(c).fetch_one(&mut *tx).await?;
        checked(pk == last, STALE)?;
        let settings:Value=query_scalar("SELECT p.settings FROM veriq_assistant_settings s JOIN \
                veriq_workspace_providers p
            ON p.workspace_id=s.workspace_id AND p.public_id=COALESCE(s.agent_provider,s.default_provider)
            WHERE s.workspace_id=? AND s.deleted=0 AND s.revision=? AND p.id=? AND p.revision=? AND p.enabled=1 \
                AND p.deleted=0 FOR SHARE")
            .bind(w)
            .bind(row
                .get::<i64,_>("settings_revision"))
            .bind(row
                .get::<i64,_>("provider_id"))
            .bind(row
                .get::<i64,_>("provider_revision"))
            .fetch_optional(&mut *tx).await?.ok_or(Fault(409,"AI_PROVIDER_CHANGED"))?;
        transport::approved(wid, &settings)?;
        let receipt = if plan {
            crate::console_plans::apply_action(&mut tx, &current, wid, r.rid, &routing["proposal"])
                .await?
        } else {
            apply(&mut tx, &current, wid, r.rid, batch).await?
        };
        let (key, body) = phrase.unzip();
        query("INSERT INTO veriq_assistant_approvals(workspace_id,conversation_id,turn_id,request_key,\
                request_hash,proposal_hash,receipt,created_by,updated_by) VALUES(?,?,?,?,?,?,?,?,?)")
            .bind(w)
            .bind(c)
            .bind(pk)
            .bind(key)
            .bind(body)
            .bind(hash)
            .bind(receipt)
            .bind(u)
            .bind(u)
            .execute(&mut *tx).await?;
        audit(
            &mut tx,
            w,
            &u.to_string(),
            if plan {
                "agent.plan.confirmed"
            } else {
                "agent.draft.confirmed"
            },
            tid,
            r.rid,
        )
        .await?;
    }
    let result = turns::detail(&mut tx, w, u, c, tid).await?;
    tx.commit().await?;
    Ok(response(result))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn confirmation_uses_only_explicit_draft_phrases() {
        for s in ["确认保存草稿。", " Confirm SAVE!! ", "confirm", "确认操作"] {
            assert!(draft_phrase(s));
        }
        for s in [
            "confirm run",
            "确认执行",
            "confirm plan",
            "do not confirm",
            "确认保存？",
        ] {
            assert!(!draft_phrase(s));
        }
    }
    #[test]
    fn typed_confirmations_cannot_cross_action_boundaries() {
        assert!(matches_phrase("确认执行！", "TRIGGER_PLAN"));
        assert!(matches_phrase("confirm plan", "SAVE_PLAN"));
        assert!(!matches_phrase("confirm run", "SAVE_PLAN"));
        assert!(!matches_phrase("确认保存草稿", "SAVE_PLAN"));
        assert!(!matches_phrase("confirm draft", "TRIGGER_PLAN"));
        assert!(!matches_phrase("confirm run?", "TRIGGER_PLAN"));
    }
    #[tokio::test]
    async fn reject_model_receipts_untrusted_writes_and_sensitive_fields() {
        for action in [
            json!({"type":"PUBLISH_RESOURCE"}),
            json!({"type":"SAVE_RESOURCE_DRAFTS","items":[]}),
            json!({
                "type": "SAVE_RESOURCE_DRAFT",
                "resource": {
                    "kind": "ENVIRONMENT",
                    "key": "test",
                    "name": "test",
                    "content": {"kind":"ENVIRONMENT"}
                }
            }),
        ] {
            for key in ["receipt", "proposal"] {
                let mut output = json!({"reply":"test","proposal":action});
                output[key] = action.clone();
                assert!(extract(&output.to_string(), "private").await.is_err());
            }
        }
        assert!(
            extract(r#"{"reply":"hello","proposal":{"secret":"s"}}"#, "private")
                .await
                .is_err()
        );
        assert!(extract("plain answer", "private").await.unwrap().is_none());
    }
}
