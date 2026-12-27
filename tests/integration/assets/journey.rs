//! Exercise the same dispatcher used by HTTP against a migrated disposable MySQL instance.
//! Everything, including fixture creation, is rolled back at the end of the test.

use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use sqlx::{Connection, MySqlConnection};
use std::io::{Cursor, Write};
use uuid::Uuid;
use veriq_assets::{dispatch, prepare, seal};

fn archive(entries: &[(&str, &str)]) -> String {
    let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
    for (name, text) in entries {
        zip.start_file(*name, zip::write::SimpleFileOptions::default())
            .unwrap();
        zip.write_all(text.as_bytes()).unwrap();
    }
    STANDARD.encode(zip.finish().unwrap().into_inner())
}

fn requirement(text: &str, revision: i64) -> Value {
    json!({"key":"CHECKOUT","title":"Checkout","expectedRevision":revision,
        "files":[{"name":"spec.md","dataBase64":STANDARD.encode(text)}]})
}

#[test]
fn selected_text_follows_source_order() {
    let lines = (1..=12)
        .map(|i| format!("line {i}"))
        .collect::<Vec<_>>()
        .join("\n");
    let expected = (1..=12)
        .map(|i| format!("spec.md#line:{i}: line {i}"))
        .collect::<Vec<_>>()
        .join("\n");
    assert_eq!(
        veriq_assets::selected_text("spec.md".into(), lines.as_bytes()).unwrap(),
        expected
    );
    let word = archive(&[(
        "word/document.xml",
        "<document><body><p><t>a</t></p><tbl><tr><tc><t>b</t></tc></tr></tbl><p><t>c</t></p></body></document>",
    )]);
    assert_eq!(
        veriq_assets::selected_text("w.docx".into(), &STANDARD.decode(word).unwrap()).unwrap(),
        "w.docx#paragraph:1: a\nw.docx#table:1:1:1: b\nw.docx#paragraph:2: c"
    );
}

#[tokio::test]
async fn citations_preserve_locations_and_never_execute_formulas() {
    let mut request = requirement("heading\n\nitem", 0);
    let word = archive(&[(
        "word/document.xml",
        "<document><body><p><r><t>title</t></r></p><tbl><tr><tc><p><t>cell</t></p></tc></tr></tbl></body></document>",
    )]);
    let excel = archive(&[
        (
            "xl/worksheets/sheet1.xml",
            r#"<sheet><c r="A3" t="s"><v>0</v></c><c r="C4"><f>1+1</f><v>42</v></c></sheet>"#,
        ),
        ("xl/sharedStrings.xml", "<sst><si><t>field</t></si></sst>"),
    ]);
    let mind = archive(&[(
        "content.json",
        r#"[{"rootTopic":{"title":"root",
        "children":{"attached":[{"title":"child","notes":{"plain":{"content":"detail"}}}]}}}]"#,
    )]);
    let files = request["files"].as_array_mut().unwrap();
    for (name, bytes) in [
        ("word.docx", word),
        ("excel.xlsx", excel),
        ("mind.xmind", mind),
    ] {
        files.push(json!({"name":name,"dataBase64":bytes}));
    }
    let output = prepare(1, "import-requirement", request).await.unwrap();
    let anchors = &output["anchors"];
    assert_eq!(anchors["spec.md#line:3"], "item");
    assert_eq!(anchors["word.docx#paragraph:1"], "title");
    assert_eq!(anchors["word.docx#table:1:1:1"], "cell");
    assert_eq!(anchors["excel.xlsx#sheet1.xml!A3"], "field");
    assert_eq!(anchors["excel.xlsx#sheet1.xml!C4"], "42");
    assert_eq!(anchors["mind.xmind#topic:1/attached/1:notes"], "detail");
}

#[tokio::test]
async fn one_bad_file_rejects_the_entire_import() {
    for (name, data) in [
        ("invalid.md", STANDARD.encode([255])),
        ("x.docx", STANDARD.encode("invalid")),
        (
            "huge.xlsx",
            archive(&[(
                "xl/worksheets/sheet1.xml",
                "<sheet><c r='A1048577'><v>1</v></c></sheet>",
            )]),
        ),
        (
            "external.docx",
            archive(&[(
                "word/document.xml",
                "<!DOCTYPE a><body><p><t>x</t></p></body>",
            )]),
        ),
    ] {
        let mut request = requirement("first", 0);
        request["files"]
            .as_array_mut()
            .unwrap()
            .push(json!({"name":name,"dataBase64":data}));
        assert!(prepare(1, "import-requirement", request).await.is_err());
    }
    let mut request = requirement("first", 0);
    request["anchors"] = json!({"forged":true});
    assert!(prepare(1, "import-requirement", request).await.is_err());
}

async fn fixture(tx: &mut MySqlConnection) -> (i64, i64, String, i64, String) {
    let uid = Uuid::new_v4().to_string();
    let actor = sqlx::query(
        "INSERT INTO veriq_accounts(public_id,email,password_hash) VALUES (?,?,'disabled')",
    )
    .bind(&uid)
    .bind(format!("{uid}@example.invalid"))
    .execute(&mut *tx)
    .await
    .unwrap()
    .last_insert_id() as i64;
    let workspace =
        sqlx::query("INSERT INTO veriq_workspaces(public_id,name) VALUES (UUID(),'Asset journey')")
            .execute(&mut *tx)
            .await
            .unwrap()
            .last_insert_id() as i64;
    sqlx::query(
        "INSERT INTO veriq_memberships(workspace_id,account_id,role) VALUES (?,?,'EDITOR')",
    )
    .bind(workspace)
    .bind(actor)
    .execute(&mut *tx)
    .await
    .unwrap();
    let (publication, public) = publication(tx, workspace, actor).await;
    (workspace, actor, uid, publication, public)
}

async fn publication(tx: &mut MySqlConnection, workspace: i64, actor: i64) -> (i64, String) {
    let compilation = sqlx::query(
        "INSERT INTO veriq_compilations
        (workspace_id,public_id,title,source,dependencies,timeout_ms,state,engine,created_by)
        VALUES (?,UUID(),'checkout','source',JSON_ARRAY(),1000,'PUBLISHED','test',?)",
    )
    .bind(workspace)
    .bind(actor)
    .execute(&mut *tx)
    .await
    .unwrap()
    .last_insert_id();
    let public = Uuid::new_v4().to_string();
    let publication=sqlx::query("INSERT INTO veriq_publications
        (workspace_id,public_id,compilation_id,revision,title,script,digest,inventory,frozen,timeout_ms,engine)
        VALUES (?,?,?,1,'checkout','script',UNHEX(SHA2('script',256)),JSON_OBJECT(),JSON_ARRAY(),1000,'test')")
        .bind(workspace).bind(&public).bind(compilation).execute(&mut *tx).await.unwrap().last_insert_id() as i64;
    (publication, public)
}

async fn select_count(tx: &mut MySqlConnection) -> usize {
    let (_, value): (String, String) = sqlx::query_as("SHOW SESSION STATUS LIKE 'Com_select'")
        .fetch_one(tx)
        .await
        .unwrap();
    value.parse().unwrap()
}

#[tokio::test]
#[ignore = "Requires a migrated disposable MySQL 8.4 database in VERIQ_TEST_DATABASE_URL"]
async fn trace_queries_each_publication_once_per_page() {
    let mut conn = MySqlConnection::connect(&std::env::var("VERIQ_TEST_DATABASE_URL").unwrap())
        .await
        .unwrap();
    let mut tx = conn.begin().await.unwrap();
    let (w, actor, _, _, shared) = fixture(&mut tx).await;
    for unique in [false, true] {
        let mut input = requirement(&"item\n".repeat(100), 0);
        input["key"] = json!(if unique { "UNIQUE" } else { "SHARED" });
        let prepared = prepare(w, "import-requirement", input).await.unwrap();
        let doc = dispatch(&mut tx, w, actor, "import-requirement", prepared)
            .await
            .unwrap();
        for n in 1..=100 {
            let id = if unique {
                publication(&mut tx, w, actor).await.1
            } else {
                shared.clone()
            };
            dispatch(
                &mut tx,
                w,
                actor,
                "link-case",
                json!({"requirementId":doc["id"],
                "publicationId":id,"anchor":format!("spec.md#line:{n}")}),
            )
            .await
            .unwrap();
        }
        for (page, count) in [(1, 100), (2, 0)] {
            let before = select_count(&mut tx).await;
            let response = dispatch(
                &mut tx,
                w,
                actor,
                "get-trace",
                json!({
                    "id":doc["id"], "page":page,"size":100,"historyPage":2,"historySize":1
                }),
            )
            .await
            .unwrap();
            let queries = select_count(&mut tx).await - before;
            assert_eq!(queries, 2 + 2 * if unique { count } else { count.min(1) });
            let rows = response["items"].as_array().unwrap();
            assert_eq!(rows.len(), count);
            assert_eq!(response["hasMore"], false);
            for (i, row) in rows.iter().enumerate() {
                assert_eq!(row["anchor"], format!("spec.md#line:{}", i + 1));
                assert_eq!(row["automated"], json!([]));
                assert_eq!(row["manual"], json!([]));
            }
        }
    }
    tx.rollback().await.unwrap();
}

#[tokio::test]
#[ignore = "Requires a migrated disposable MySQL 8.4 database in VERIQ_TEST_DATABASE_URL"]
async fn immutable_versions_editor_isolation_and_manual_retests() {
    let mut conn = MySqlConnection::connect(&std::env::var("VERIQ_TEST_DATABASE_URL").unwrap())
        .await
        .unwrap();
    let mut tx = conn.begin().await.unwrap();
    let (w, actor, uid, pid, publication) = fixture(&mut tx).await;
    let (other, other_actor, ..) = fixture(&mut tx).await;
    macro_rules! call {
        ($action:expr,$input:expr) => {
            dispatch(
                &mut tx,
                w,
                actor,
                $action,
                prepare(w, $action, $input).await.unwrap(),
            )
            .await
        };
    }
    let first = call!("import-requirement", requirement("original", 0)).unwrap();
    let old = first["id"].clone();
    let request = json!({"id":old});
    assert_eq!(
        dispatch(&mut tx, other, other_actor, "get-version", request)
            .await
            .unwrap_err()
            .status,
        404
    );
    assert_eq!(
        call!("import-requirement", requirement("stale", 0))
            .unwrap_err()
            .status,
        409
    );
    let link = json!({"requirementId":old,"publicationId":publication,"anchor":"spec.md#line:1"});
    let linked = call!("link-case", link.clone()).unwrap();
    assert_eq!(call!("link-case", link.clone()).unwrap(), linked);
    let dashboard = call!("get-dashboard", json!({"days":7})).unwrap();
    assert_eq!(dashboard["requirements"]["covered"], 1);
    let current = call!("import-requirement", requirement("changed", 1)).unwrap();
    assert_eq!(current["diff"]["changed"][0], "spec.md#line:1");
    let trace = call!("get-trace", json!({"id":current["id"]})).unwrap();
    assert_eq!(trace["items"][0]["impact"], "RETEST_REQUIRED");
    let original = call!(
        "get-source",
        json!({"id":first["sources"][0]["id"],"parentId":old})
    )
    .unwrap();
    assert_eq!(original["dataBase64"], STANDARD.encode("original"));
    let source = json!({"id":first["sources"][0]["id"],"parentId":old});
    sqlx::query(
        "UPDATE veriq_requirement_sources SET content='tampered' WHERE workspace_id=? AND public_id=?",
    )
    .bind(w)
    .bind(source["id"].as_str().unwrap())
    .execute(&mut *tx)
    .await
    .unwrap();
    assert_eq!(call!("get-source", source).unwrap_err().status, 410);
    let unlink = json!({"parentId":old,"id":linked["id"]});
    call!("unlink-case", unlink.clone()).unwrap();
    assert_ne!(call!("link-case", link).unwrap(), linked);
    assert!(call!("unlink-case", unlink).is_err());

    // A working copy is bound to both its editor and exact edit sequence.
    let dataset = json!({"kind":"DATASET","key":"USERS","title":"Users","expectedRevision":0,
        "body":{"rows":[{"key":"a"},{"key":"b"}]}});
    let data = call!("save-version", dataset.clone()).unwrap();
    for invalid in [
        json!({"key":"a","access_token":"private"}),
        json!({"key":"a","n":9007199254740992u64}),
        json!({"key":"a","n":1.1}),
    ] {
        assert!(call!("get-precheck", json!({"rows":[invalid]})).is_err());
    }
    let copy = call!("copy-table", json!({"id":data["id"]})).unwrap();
    let page = json!({"id":copy["id"],"expectedRevision":1,"page":2,"size":1});
    assert_eq!(
        dispatch(&mut tx, w, other_actor, "get-table", page.clone())
            .await
            .unwrap_err()
            .status,
        404
    );
    assert_eq!(
        call!("get-table", page.clone()).unwrap()["rows"][0]["key"],
        "b"
    );
    call!(
        "replace-table",
        json!({"id":copy["id"],"expectedRevision":1,"rows":[{"key":"c"}]})
    )
    .unwrap();
    assert_eq!(call!("get-table", page).unwrap_err().status, 409);
    let flow = call!(
        "save-version",
        json!({"kind":"FLOW","key":"LOGIN","title":"Login","expectedRevision":0,
        "body":{"source":"export const login = () => {}"},"dependencies":[data["id"]]})
    )
    .unwrap();
    let mut cyclic = dataset;
    cyclic["expectedRevision"] = json!(1);
    cyclic["dependencies"] = json!([flow["id"]]);
    assert_eq!(
        call!("save-version", cyclic).unwrap_err().code,
        "DEPENDENCY_CYCLE"
    );
    call!(
        "freeze-table",
        json!({"id":copy["id"],"expectedRevision":2,"key":"USERS",
        "title":"Users","expectedAssetRevision":1})
    )
    .unwrap();
    let sealed = seal(
        &mut tx,
        w,
        actor,
        pid,
        &[flow["id"].as_str().unwrap().into()],
    )
    .await
    .unwrap();
    assert_eq!(sealed[0]["body"]["rows"][0]["key"], "a");

    // A later passing observation closes only its own defect, retaining earlier failure history.
    let assignment = json!({"publicationId":publication,"assigneeId":uid,"title":"Check",
        "steps":[{"instruction":"submit","expected":"success"}]});
    let mut completed = Vec::new();
    for outcome in ["FAILED", "BLOCKED", "PASSED"] {
        let manual = call!("assign-manual", assignment.clone()).unwrap();
        let id = manual["id"].clone();
        let step =
            json!({"id":id,"expectedRevision":1,"index":0,"outcome":outcome,"observation":"seen"});
        assert!(call!("complete-manual", json!({"id":id,"expectedRevision":1})).is_err());
        assert_eq!(
            dispatch(&mut tx, w, other_actor, "record-step", step.clone())
                .await
                .unwrap_err()
                .status,
            403
        );
        call!("record-step", step.clone()).unwrap();
        assert_eq!(call!("record-step", step).unwrap_err().status, 409);
        let final_result = call!("complete-manual", json!({"id":id,"expectedRevision":2})).unwrap();
        assert_eq!(final_result["outcome"], outcome);
        assert!(call!("complete-manual", json!({"id":id,"expectedRevision":3})).is_err());
        completed.push(id);
    }
    assert!(
        call!(
            "open-defect",
            json!({"manualId":completed[2],"title":"failure"})
        )
        .is_err()
    );
    let defect = call!(
        "open-defect",
        json!({"manualId":completed[0],"title":"failure",
        "attachments":[{"name":"note.txt","dataBase64":STANDARD.encode("error")}]})
    )
    .unwrap();
    let id = &defect["id"];
    assert!(
        call!(
            "record-retest",
            json!({"id":id,"expectedRevision":1,"manualId":completed[0]})
        )
        .is_err()
    );
    for (index, manual) in completed.iter().enumerate().skip(1) {
        call!(
            "record-retest",
            json!({"id":id,"expectedRevision":index,"manualId":manual})
        )
        .unwrap();
    }
    let detail = call!("get-defect", json!({"id":id})).unwrap();
    assert_eq!(detail["state"], "CLOSED");
    assert_eq!(detail["retests"][0]["outcome"], "BLOCKED");
    assert_eq!(detail["retests"][1]["outcome"], "PASSED");
    assert_eq!(
        call!("get-manual", json!({"id":completed[0]})).unwrap()["outcome"],
        "FAILED"
    );
    let attachment = json!({"parentId":id,"id":detail["attachments"][0]["id"]});
    assert_eq!(
        call!("get-attachment", attachment).unwrap()["dataBase64"],
        STANDARD.encode("error")
    );
    let metrics = call!("get-dashboard", json!({"days":7})).unwrap();
    assert_eq!(metrics["requirements"]["covered"], 0);
    assert_eq!(metrics["totals"]["manual"]["FAILED"], 1);
    assert_eq!(metrics["totals"]["defects"]["CLOSED"], 1);
    tx.rollback().await.unwrap();
}

#[tokio::test]
#[ignore = "Requires VERIQ_TEST_DATABASE_URL and a disposable 32-byte VERIQ_ASSET_KEY in hex"]
async fn credential_requires_live_sealed_attempt_and_matching_identity() {
    use veriq_assets::resolve;
    let mut conn = MySqlConnection::connect(&std::env::var("VERIQ_TEST_DATABASE_URL").unwrap())
        .await
        .unwrap();
    let mut tx = conn.begin().await.unwrap();
    let (w, actor, _, pid, _) = fixture(&mut tx).await;
    let mut request = json!({"key":"login","title":"Checkout","secret":{"password":" "},
        "expectedRevision":0,"allowedIdentities":["buyer","seller"]});
    assert!(
        dispatch(&mut tx, w, actor, "rotate-credential", request.clone())
            .await
            .is_err()
    );
    request["secret"] = json!({"password":"synthetic-password","username":"synthetic-user"});
    let result = dispatch(&mut tx, w, actor, "rotate-credential", request.clone())
        .await
        .unwrap();
    let version: Uuid = serde_json::from_value(result["id"].clone()).unwrap();
    let frozen = seal(&mut tx, w, actor, pid, &[version.to_string()])
        .await
        .unwrap();
    assert!(!frozen.to_string().contains("synthetic-password"));
    request["expectedRevision"] = json!(1);
    let next = dispatch(&mut tx, w, actor, "rotate-credential", request.clone())
        .await
        .unwrap();
    let rotated: Uuid = serde_json::from_value(next["id"].clone()).unwrap();

    let device = sqlx::query(
        "INSERT INTO veriq_runtimes(workspace_id,public_id,name,engine,token_hash)
        VALUES (?,UUID(),'test','test',UNHEX(SHA2(UUID(),256)))",
    )
    .bind(w)
    .execute(&mut *tx)
    .await
    .unwrap()
    .last_insert_id();
    let run = sqlx::query(
        "INSERT INTO veriq_runs(workspace_id,public_id,request_key,digest,publication_id)
        VALUES (?,UUID(),UUID(),UNHEX(SHA2('run',256)),?)",
    )
    .bind(w)
    .bind(pid)
    .execute(&mut *tx)
    .await
    .unwrap()
    .last_insert_id();
    let job = sqlx::query(
        "INSERT INTO veriq_jobs(workspace_id,public_id,run_id,publication_id,matrix_index,\
            payload,state,fence)
        VALUES (?,UUID(),?,?,0,JSON_OBJECT('identity','buyer'),'RUNNING',1)",
    )
    .bind(w)
    .bind(run)
    .bind(pid)
    .execute(&mut *tx)
    .await
    .unwrap()
    .last_insert_id();
    let attempt=sqlx::query("INSERT INTO veriq_attempts(workspace_id,public_id,runtime_id,job_id,epoch,fence,
        lease_hash,nonce,expires_at,phase,capacity,evidence) VALUES (?,UUID(),?,?,1,1,UNHEX(SHA2('lease',256)),
        UUID(),UTC_TIMESTAMP(6)+INTERVAL 60 SECOND,'ACTIVATED','HELD','PENDING')")
        .bind(w).bind(device).bind(job).execute(&mut *tx).await.unwrap().last_insert_id() as i64;
    assert!(
        resolve(&mut tx, w, attempt, rotated, "buyer")
            .await
            .is_err()
    );
    assert!(
        resolve(&mut tx, w, attempt, version, "seller")
            .await
            .is_err()
    );
    assert_eq!(
        resolve(&mut tx, w, attempt, version, "buyer")
            .await
            .unwrap(),
        request["secret"]
    );
    sqlx::query("UPDATE veriq_attempts SET cancel=1 WHERE id=?")
        .bind(attempt)
        .execute(&mut *tx)
        .await
        .unwrap();
    assert!(
        resolve(&mut tx, w, attempt, version, "buyer")
            .await
            .is_err()
    );
    tx.rollback().await.unwrap();
}
