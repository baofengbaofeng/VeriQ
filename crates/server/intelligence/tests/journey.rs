//! Run against a migrated disposable *_test schema. The only model endpoint is an ephemeral loopback fixture.
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{MySqlPool, query, query_scalar};
use std::{env, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};
use uuid::Uuid;
use veriq_intelligence::{dispatch, mcp};

async fn employee(pool: &MySqlPool, w: i64) -> (i64, Vec<u8>) {
    let id = Uuid::new_v4();
    let user =
        query("INSERT INTO veriq_accounts(public_id,email,password_hash) VALUES(?,?,'disabled')")
            .bind(id.to_string())
            .bind(format!("{id}@example.test"))
            .execute(pool)
            .await
            .unwrap()
            .last_insert_id() as i64;
    let token = Sha256::digest(id.as_bytes()).to_vec();
    query(
        "INSERT INTO veriq_sessions(account_id,token_hash,csrf_hash,expires_at) VALUES(?,?,?,\
            UTC_TIMESTAMP(6)+INTERVAL 1 HOUR)",
    )
    .bind(user)
    .bind(&token)
    .bind(&token)
    .execute(pool)
    .await
    .unwrap();
    query("INSERT INTO veriq_memberships(workspace_id,account_id,role) VALUES(?,?,'ADMIN')")
        .bind(w)
        .bind(user)
        .execute(pool)
        .await
        .unwrap();
    (user, token)
}

async fn manual(pool: &MySqlPool, w: i64, user: i64) -> Uuid {
    let compilation = query(
        "INSERT INTO veriq_compilations(workspace_id,public_id,title,source,dependencies,\
            timeout_ms,state,engine,created_by)
        VALUES(?,?,'Example','',JSON_ARRAY(),1000,'READY','mock',?)",
    )
    .bind(w)
    .bind(Uuid::new_v4().to_string())
    .bind(user)
    .execute(pool)
    .await
    .unwrap()
    .last_insert_id();
    let publication = query(
        "INSERT INTO veriq_publications(workspace_id,public_id,compilation_id,revision,title,\
            script,digest,inventory,frozen,timeout_ms,engine)
        VALUES(?,?,?,1,'Example','',RANDOM_BYTES(32),JSON_ARRAY(),JSON_OBJECT(),1000,'mock')",
    )
    .bind(w)
    .bind(Uuid::new_v4().to_string())
    .bind(compilation)
    .execute(pool)
    .await
    .unwrap()
    .last_insert_id();
    let id = Uuid::new_v4();
    query("INSERT INTO veriq_manual_tests(workspace_id,public_id,publication_id,assignee_id,title,revision,\
            steps,observations,outcome,created_by,updated_by)
        VALUES(?,?,?,?,'Failed checkout',2,JSON_ARRAY(),JSON_OBJECT(),'FAILED',?,?)")
        .bind(w).bind(id.to_string()).bind(publication).bind(user).bind(user).bind(user).execute(pool).await.unwrap();
    id
}

#[tokio::test]
#[ignore = "requires migrated VERIQ_TEST_DATABASE_URL"]
async fn journey() {
    if env::var_os("VERIQ_LOOPBACK_AI_TEST").is_some() {
        run().await;
        return;
    }
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let config = json!({
        "loopback": {
            "endpoint": format!("http://{}/model",listener.local_addr().unwrap()),
            "model": "fixture"
        }
    });
    let provider = tokio::spawn(async move {
        let (mut client, _) = listener.accept().await.unwrap();
        let mut buf = [0; 16384];
        let n = client.read(&mut buf).await.unwrap();
        assert!(buf[..n].starts_with(b"POST /model"));
        let body = concat!(
            "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"hidden\",\"content\":\"Result \"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"内容\"},\"finish_reason\":\"stop\"}]}\n\n",
            "data: {\"choices\":[],\"usage\":{\"total_tokens\":17}}\n\n",
            "data: [DONE]\n\n"
        );
        client
            .write_all(
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: \
                {}\r\n\r\n",
                    body.len()
                )
                .as_bytes(),
            )
            .await
            .unwrap();
        for chunk in body.as_bytes().chunks(13) {
            client.write_all(chunk).await.unwrap();
            tokio::time::sleep(Duration::from_millis(3)).await;
        }
    });
    let status = tokio::process::Command::new(env::current_exe().unwrap())
        .args(["--ignored", "--exact", "journey", "--nocapture"])
        .env("VERIQ_LOOPBACK_AI_TEST", "1")
        .env("VERIQ_AI_PROVIDERS", config.to_string())
        .status()
        .await
        .unwrap();
    assert!(status.success());
    provider.await.unwrap();
}

async fn run() {
    let url = env::var("VERIQ_TEST_DATABASE_URL").unwrap();
    assert!(url.ends_with("_test"));
    let pool = MySqlPool::connect(&url).await.unwrap();
    let w = query("INSERT INTO veriq_workspaces(public_id,name) VALUES(?,'AI test')")
        .bind(Uuid::new_v4().to_string())
        .execute(&pool)
        .await
        .unwrap()
        .last_insert_id() as i64;
    let (user, token) = employee(&pool, w).await;
    let (other, other_token) = employee(&pool, w).await;
    let call =
        |action: &'static str, input: Value| dispatch(&pool, token.clone(), w, user, action, input);
    let config =
        json!({"expectedRevision":0,"provider":"loopback","tokenLimit":10000,"maxOutput":200});
    call("configure", config.clone()).await.unwrap();
    assert!(call("configure", config).await.is_err());
    let cid = call("create-conversation", json!({"title":"Checkout"}))
        .await
        .unwrap()["id"]
        .clone();
    let draft = call("create-conversation", json!({"title":"Private draft"}))
        .await
        .unwrap();
    assert!(draft["createdAt"].as_str().unwrap().ends_with('Z'));
    let probe = json!({"id":draft["id"]});
    for action in ["conversation", "archive-conversation"] {
        assert_eq!(
            dispatch(&pool, other_token.clone(), w, other, action, probe.clone())
                .await
                .unwrap_err()
                .status,
            404
        );
    }
    let renamed = call(
        "rename-conversation",
        json!({"id":draft["id"],"title":"Renamed"}),
    )
    .await
    .unwrap();
    assert_eq!(renamed["title"], "Renamed");
    call("archive-conversation", probe.clone()).await.unwrap();
    let archived = call("conversation", probe).await.unwrap();
    assert_eq!(archived["archived"], 1);
    for (archived, count) in [(false, 0), (true, 1)] {
        let page = call(
            "conversations",
            json!({"archived":archived,"page":1,"size":1,"q":"RENAMED"}),
        )
        .await
        .unwrap();
        assert_eq!(page["total"], count);
    }
    assert_eq!(
        call(
            "preview",
            json!({
                "conversationId": draft["id"],
                "prompt": "Follow up",
                "purpose": "generate",
                "requestKey": Uuid::new_v4()
            })
        )
        .await
        .unwrap_err()
        .status,
        409
    );
    let mut ask =
        json!({"conversationId":cid,"prompt":" ","purpose":"generate","requestKey":Uuid::new_v4()});
    for action in ["preview", "send"] {
        assert_eq!(call(action, ask.clone()).await.unwrap_err().status, 400);
    }
    ask["prompt"] = json!("Check checkout.");
    let preview = call("preview", ask.clone()).await.unwrap();
    assert!(call("send", ask.clone()).await.is_err());
    ask["contextDigest"] = preview["contextDigest"].clone();
    let (r1, r2) = tokio::join!(call("send", ask.clone()), call("send", ask.clone()));
    let id = r1.unwrap()["turnId"].clone();
    assert_eq!(id, r2.unwrap()["turnId"]);
    ask["prompt"] = json!("Changed");
    assert_eq!(call("send", ask).await.unwrap_err().status, 409);
    let cursor = json!({"turnId":id,"after":0});
    assert_eq!(
        dispatch(&pool, other_token, w, other, "events", cursor.clone())
            .await
            .unwrap_err()
            .status,
        404
    );
    // Drop the initial delivery. The model task must finish exactly once without a live reader.
    let events = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let page = call("events", cursor.clone()).await.unwrap();
            if page["status"] != "RUNNING" {
                break page;
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(events["status"], "COMPLETED", "{events}");
    assert_eq!(events["items"][0]["text"], "Result ");
    let replay = call("events", json!({"turnId":id,"after":1}))
        .await
        .unwrap();
    assert_eq!(replay["items"], json!([{"cursor":2,"text":"内容"}]));
    let history = call("history", json!({"conversationId":cid,"page":1,"size":10}))
        .await
        .unwrap();
    assert_eq!(history["items"][0]["answer"], "Result 内容");
    assert!(!history.to_string().contains("hidden"));
    // A delta writer takes a shared primary-key lock before validating the
    // composite foreign key. A polling request must not lock unrelated turns
    // in the opposite order while looking for expired reservations.
    let mut writer = pool.begin().await.unwrap();
    let pk: i64 = query_scalar("SELECT id FROM veriq_turns WHERE public_id=?")
        .bind(id.as_str().unwrap())
        .fetch_one(&mut *writer)
        .await
        .unwrap();
    query("SELECT id FROM veriq_turns WHERE id=? FOR SHARE")
        .bind(pk)
        .fetch_one(&mut *writer)
        .await
        .unwrap();
    let budget = tokio::time::timeout(Duration::from_secs(3), call("providers", json!({})))
        .await
        .expect("expiry scan waited on an unexpired turn")
        .unwrap();
    writer.rollback().await.unwrap();
    assert_eq!(budget["policy"]["spent"], 17);
    assert_eq!(budget["policy"]["reserved"], 0);
    call(
        "configure",
        json!({"expectedRevision":1,"provider":"loopback","tokenLimit":17,"maxOutput":200}),
    )
    .await
    .unwrap();
    let mid = manual(&pool, w, user).await;
    let mut ask = json!({
        "conversationId": cid,
        "prompt": "Explain",
        "purpose": "analyze",
        "requestKey": Uuid::new_v4(),
        "manualId": mid
    });
    let preview = call("preview", ask.clone()).await.unwrap();
    assert!(preview.to_string().contains("Failed checkout"));
    ask["contextDigest"] = preview["contextDigest"].clone();
    assert_eq!(call("send", ask).await.unwrap_err().status, 429);
    let count: i64 = query_scalar("SELECT COUNT(*) FROM veriq_model_attempts WHERE workspace_id=?")
        .bind(w)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(count, 1);
    let grant = call("grant-mcp", json!({})).await.unwrap();
    let secret = grant["token"].as_str().unwrap();
    let request = json!({"manualId":mid,"expectedRevision":2,"title":"Checkout failure"});
    let proposal = mcp(&pool, secret, "propose", request.clone())
        .await
        .unwrap();
    let decision = json!({"id":proposal["id"],"digest":proposal["digest"],"approve":true});
    let apply = json!({"id":proposal["id"]});
    assert!(
        mcp(&pool, secret, "decide", decision.clone())
            .await
            .is_err()
    );
    assert!(mcp(&pool, secret, "apply", apply.clone()).await.is_err());
    call("decide", decision.clone()).await.unwrap();
    assert!(call("decide", decision).await.is_err());
    assert!(call("apply", apply.clone()).await.is_err());
    let (one, two) = tokio::join!(
        mcp(&pool, secret, "apply", apply.clone()),
        mcp(&pool, secret, "apply", apply)
    );
    assert_eq!(one.unwrap(), two.unwrap());
    let stale = mcp(&pool, secret, "propose", request.clone())
        .await
        .unwrap();
    let mut wrong = json!({"id":stale["id"],"digest":"tampered","approve":true});
    assert_eq!(call("decide", wrong.clone()).await.unwrap_err().status, 409);
    wrong["digest"] = stale["digest"].clone();
    call("decide", wrong).await.unwrap();
    query("UPDATE veriq_manual_tests SET revision=3 WHERE workspace_id=?")
        .bind(w)
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        mcp(&pool, secret, "apply", json!({"id":stale["id"]}))
            .await
            .unwrap_err()
            .status,
        409
    );
    let mut request = request;
    request["expectedRevision"] = json!(3);
    let next = mcp(&pool, secret, "propose", request).await.unwrap();
    call(
        "decide",
        json!({"id":next["id"],"digest":next["digest"],"approve":true}),
    )
    .await
    .unwrap();
    query("UPDATE veriq_memberships SET revision=revision+1,role='VIEWER' WHERE workspace_id=? AND account_id=?")
        .bind(w).bind(user).execute(&pool).await.unwrap();
    assert_eq!(
        mcp(&pool, secret, "apply", json!({"id":next["id"]}))
            .await
            .unwrap_err()
            .status,
        403
    );
    let receipts: i64 =
        query_scalar("SELECT COUNT(*) FROM veriq_tool_receipts WHERE workspace_id=?")
            .bind(w)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(receipts, 1);
}
