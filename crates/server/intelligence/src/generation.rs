//! Explicit confirmation copies only a reviewed source file into shared assets.
//! Private attribution stays in the owner-scoped receipt, never in the draft.
use super::*;

/// Bind explicit confirmation to a private turn and a particular shared asset revision. The answer
/// digest and the expected asset revision protect against independent changes on the two sides.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Save {
    request_id: Uuid,
    turn_id: Uuid,
    expected_sha256: String,
    key: String,
    title: String,
    expected_revision: i64,
    dependencies: Vec<Uuid>,
}

/// Extract one complete source candidate from a plain answer or one supported code fence. This is a
/// format check only. Saving a draft does not authorize running or publishing the generated code.
fn proposal(answer: &str) -> Result<&str> {
    let body = answer.trim();
    let source = if body.starts_with("```") {
        let (language, rest) = body.split_once('\n').ok_or(INVALID)?;
        check(
            matches!(language.trim_end(), "```ts" | "```typescript" | "```"),
            INVALID,
        )?;
        // Require the closing delimiter at the end of the trimmed answer. Ignoring surrounding
        // commentary could make the saved source differ from what the user thought they confirmed.
        rest.strip_suffix("\n```").ok_or(INVALID)?.trim()
    } else {
        body
    };
    check(
        !source.contains("```")
            && source.len() <= 262144
            && source.starts_with("export default async function"),
        INVALID,
    )?;
    text(source, 262144)?;
    Ok(source)
}

/// Copy an explicitly selected answer into a case version in the caller's transaction. Resolve the
/// source from the authenticated conversation rather than accepting replacement code in the confirmation
/// request.
pub(super) async fn save(db: &mut MySqlConnection, a: Actor, input: Value) -> Result<Value> {
    // Include the entire request, including the key, requested revision and ordered dependencies, in
    // the replay identity. Reviewing the same answer does not authorize a different destination.
    let fingerprint = hash(veriq_crypto::canonical_json(input.clone()));
    let s: Save = parse(input)?;
    check(
        !s.request_id.is_nil()
            && !s.turn_id.is_nil()
            && s.expected_revision >= 0
            && s.dependencies.len() <= 128
            && s.expected_sha256.len() == 64
            && s.expected_sha256
                .bytes()
                .all(|v| v.is_ascii_hexdigit() && !v.is_ascii_uppercase()),
        INVALID,
    )?;
    // Require ownership of both the turn and the active conversation. A workspace editor cannot import
    // another employee's private answer by supplying its public ID.
    let turn = query(
        "SELECT t.id,t.purpose,t.state,t.answer FROM veriq_turns t
        JOIN veriq_conversations c ON c.id=t.conversation_id AND c.workspace_id=t.workspace_id
        WHERE t.workspace_id=? AND t.public_id=? AND t.created_by=? AND c.created_by=?
        AND c.archived=0 AND c.deleted=0 AND t.deleted=0 FOR UPDATE",
    )
    .bind(a.w)
    .bind(s.turn_id.to_string())
    .bind(a.user)
    .bind(a.user)
    .fetch_one(&mut *db)
    .await?;
    check(
        turn.get::<String, _>("purpose") == "generate"
            && turn.get::<String, _>("state") == "COMPLETED",
        STALE,
    )?;
    let id: i64 = turn.get("id");
    let answer = turn.get::<Option<String>, _>("answer").ok_or(INVALID)?;
    // Confirm the complete original answer before trimming whitespace or extracting source. The
    // resulting case version has its own content digest with a different scope.
    let digest = hash(&answer);
    check(hex::encode(&digest) == s.expected_sha256, STALE)?;
    // A previous save for this turn can satisfy an identical retry. Return its immutable version
    // metadata even if the draft has advanced since the first successful confirmation.
    if let Some(row)=query("SELECT g.request_hash,v.public_id,v.asset_key,v.revision,v.digest
        FROM veriq_generated_cases g JOIN veriq_asset_versions v ON v.id=g.version_id AND v.workspace_id=g.workspace_id
        WHERE g.workspace_id=? AND g.turn_id=? AND g.created_by=? AND g.deleted=0 AND v.deleted=0 FOR SHARE")
        .bind(a.w).bind(id).bind(a.user).fetch_optional(&mut *db).await?{
        check(row.get::<Vec<u8>,_>("request_hash")==fingerprint,STALE)?;
        return Ok(json!({"id":row.get::<String,_>("public_id"),"key":row.get::<String,_>("asset_key"),
            "revision":row.get::<i64,_>("revision"),"sha256":hex::encode(row.get::<Vec<u8>,_>("digest"))}));
    }
    let source = proposal(&answer)?;
    // Pass only the selected source and explicit asset inputs into the shared version. Prompt history
    // and the private turn remain confined to the owner's receipt.
    let draft = veriq_assets::dispatch(
        db,
        a.w,
        a.user,
        "save-version",
        json!({
            "kind":"CASE","title":s.title,"key":s.key,"expectedRevision":s.expected_revision,
            "dependencies":s.dependencies,"body":{"source":source}
        }),
    )
    .await
    .map_err(|e| error(e.status, e.code))?;
    let target = draft["id"].as_str().ok_or(STORAGE)?;
    // Resolve the newly returned version inside this workspace before linking it to the turn. Any
    // failure to bind that row must roll back the shared save as well.
    let saved=query("INSERT INTO veriq_generated_cases(workspace_id,turn_id,version_id,request_key,request_hash,\
            answer_hash,created_by,updated_by)
        SELECT workspace_id,?,id,?,?,?,?,? FROM veriq_asset_versions WHERE workspace_id=? AND public_id=? AND \
            kind='CASE' AND deleted=0")
        .bind(id)
        .bind(s
            .request_id
            .to_string())
        .bind(fingerprint)
        .bind(digest)
        .bind(a
            .user)
        .bind(a
            .user)
        .bind(a
            .w)
        .bind(target)
        .execute(&mut *db).await?;
    check(saved.rows_affected() == 1, STALE)?;
    a.audit(db, "ai.save-generated-case", target).await?;
    Ok(draft)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn copies_only_one_complete_typescript_proposal() {
        let source = "export default async function checkout() {}";
        assert_eq!(proposal(source).unwrap(), source);
        assert_eq!(
            proposal(&format!("```ts\r\n{source}\r\n```")).unwrap(),
            source
        );
        for body in [
            "",
            "some notes",
            "```ts\nexport default async function test() {}",
            "```js\nexport default async function test() {}\n```",
            "```ts\nexport default async function a() {}\n```\n```ts\nmore\n```",
        ] {
            assert_eq!(proposal(body), Err(INVALID));
        }
    }
}
