//! Navigation cards carry a fixed capability, never a model-selected URL or authorization.
use super::*;

pub(super) const GUIDE: &str = "To suggest navigation only, return JSON with exactly reply (nonempty string) \
        and workspaceForm (one capability string). Choices: ENVIRONMENT, FIXTURE, HTTP_DATASET, \
        AUTH_CREDENTIALS, DEVICE_ACCESS, DEVICE_CREDENTIAL_DELIVERY, CI_PLAN_TOKENS, WORKSPACE_MEMBERS, \
        AI_PROVIDERS, NOTIFICATION_INBOX, WORKSPACE_ARCHIVE, REPORT_EVIDENCE, WORKSPACE_AUDIT, LOCAL_RETENTION. \
        This never performs a write.";

fn permitted(a: &Access, capability: &str) -> bool {
    match capability {
        "ENVIRONMENT" | "AUTH_CREDENTIALS" | "DEVICE_CREDENTIAL_DELIVERY" => a.environment,
        "FIXTURE" | "HTTP_DATASET" => a.edit,
        "WORKSPACE_MEMBERS" => a.members,
        "DEVICE_ACCESS" | "CI_PLAN_TOKENS" | "AI_PROVIDERS" => a.workspace,
        "WORKSPACE_ARCHIVE" => a.owner,
        "REPORT_EVIDENCE" => a.download,
        "WORKSPACE_AUDIT" => a.audit,
        "NOTIFICATION_INBOX" | "LOCAL_RETENTION" => true,
        _ => false,
    }
}

pub(super) fn extract(answer: &str, wid: &str, a: &Access) -> Result<Option<(String, Value)>> {
    let Ok(value) = serde_json::from_str::<Value>(answer) else {
        return Ok(None);
    };
    let Some(form) = value.get("workspaceForm") else {
        return Ok(None);
    };
    let cap = form.as_str().ok_or(INVALID)?;
    let reply = value["reply"].as_str().ok_or(INVALID)?;
    checked(
        !reply.trim().is_empty()
            && value.as_object().is_some_and(|obj| obj.len() == 2)
            && permitted(a, cap),
        INVALID,
    )?;
    Ok(Some((
        reply.to_owned(),
        json!({"type":"OPEN_WORKSPACE_FORM","workspaceId":wid,"capability":cap}),
    )))
}

pub(super) fn verify(a: &Access, turn: &Value) -> Result<Value> {
    checked(!a.archived, Fault(409, "WORKSPACE_ARCHIVED"))?;
    let card = &turn["workspaceForm"];
    let cap = card["capability"].as_str().ok_or(MISSING)?;
    checked(
        turn["status"] == "COMPLETED" && permitted(a, cap),
        FORBIDDEN,
    )?;
    Ok(card.clone())
}

// Called within the business transaction. Never copy a body, account token or model text to a receipt.
pub(crate) async fn record(
    db: &mut Db,
    r: &Request<'_>,
    a: &Access,
    cap: &str,
    action: &str,
    target: &str,
) -> Result<()> {
    let Some(turn) = header(r.headers, "x-veriq-agent-form") else {
        return Ok(());
    };
    let tid = Uuid::parse_str(turn).map_err(|_| INVALID)?;
    checked(permitted(a, cap), FORBIDDEN)?;
    let count=query("UPDATE veriq_assistant_turns t JOIN veriq_conversations c ON c.workspace_id=t.workspace_id \
            AND c.id=t.conversation_id
        SET t.routing=JSON_SET(t.routing,'$.workspaceFormReceipts',\
            JSON_ARRAY_APPEND(COALESCE(t.routing->'$.workspaceFormReceipts',JSON_ARRAY()),'$',JSON_OBJECT('id',\
            ?,'action',?,'capability',?,'targetId',?,'createdAt',DATE_FORMAT(UTC_TIMESTAMP(6),\
            '%Y-%m-%dT%H:%i:%s.%fZ'))))
        WHERE t.public_id=? AND t.workspace_id=? AND t.created_by=? AND t.deleted=0 AND t.state='COMPLETED'
        AND c.created_by=? AND c.archived=0 AND c.deleted=0 AND t.routing->>'$.workspaceForm.capability'=?")
        .bind(id())
        .bind(action)
        .bind(cap)
        .bind(target)
        .bind(tid
            .to_string())
        .bind(a
            .w)
        .bind(a
            .uid)
        .bind(a
            .uid)
        .bind(cap)
        .execute(db).await?.rows_affected();
    checked(count == 1, FORBIDDEN)
}

#[test]
fn forms_never_supply_urls_or_grant_permissions() {
    let viewer = Access::default();
    for body in [
        r#"{"reply":"ok","workspaceForm":"WORKSPACE_ARCHIVE"}"#,
        r#"{"reply":"ok","workspaceForm":"http://invalid"}"#,
        r#"{"reply":"ok","workspaceForm":"NOTIFICATION_INBOX","url":"hidden"}"#,
    ] {
        assert!(extract(body, "w", &viewer).is_err());
    }
    let (_, card) = extract(
        r#"{"reply":"ok","workspaceForm":"NOTIFICATION_INBOX"}"#,
        "w",
        &viewer,
    )
    .unwrap()
    .unwrap();
    assert_eq!(card["workspaceId"], "w");
    assert!(
        verify(
            &Access {
                archived: true,
                ..viewer
            },
            &json!({"workspaceForm":card,"status":"COMPLETED"})
        )
        .is_err()
    );
}
