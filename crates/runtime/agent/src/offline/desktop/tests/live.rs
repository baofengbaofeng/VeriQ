//! Run two real Supervisors in a private journal without starting a device service.
use super::*;
use crate::Assignment;
use std::{env, fs, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    time::{sleep, timeout},
};

// Exercise the real activation and renewal client against a loopback lease fixture.
async fn lease(listener: TcpListener, id: Uuid) -> Result<()> {
    for op in ["activate", "heartbeat"] {
        let (mut stream, _) = listener.accept().await?;
        let mut bytes = Vec::new();
        while !bytes.ends_with(b"}") {
            ensure!(
                stream.read_buf(&mut bytes).await? > 0 && bytes.len() < 8192,
                "invalid request"
            );
        }
        let request = String::from_utf8(bytes)?;
        assert!(request.starts_with(&format!("POST /api/v1/runtime/attempts/{id}/{op} ")));
        let now = OffsetDateTime::now_utc();
        let body = json!({
            "phase":"RUNNING","capacity":"HELD","cancel":false,
            "serverTime":veriq_clock::stamp(now),
            "expiresAt":veriq_clock::stamp(now+time::Duration::seconds(45)),
        })
        .to_string();
        let response = format!(
            "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
            body.len(),
        );
        stream.write_all(response.as_bytes()).await?;
    }
    Ok(())
}

#[tokio::test]
#[ignore = "requires VERIQ_SUPERVISOR and the pinned Playwright browser"]
async fn report_conflict_preserves_a_live_sibling_renewal_and_controlled_stop() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().join("profile");
    let _guard = profile::lock(&root)?;
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let mut rt = runtime(root, format!("http://{}", listener.local_addr()?)).await?;
    rt.supervisor = fs::canonicalize(env::var("VERIQ_SUPERVISOR")?)?;
    rt.epoch = Uuid::new_v4().to_string();
    rt.headless = env::var_os("VERIQ_TEST_HEADED_ONLINE").is_none();
    let workspace = Uuid::new_v4();
    let mut owner = coordinator(&rt, workspace).await?;
    let package = Uuid::new_v4();
    let hash = sign(&rt, workspace, package, json!({}))?;
    assert!(crate::inventory::verify_headless().await);

    let id = Uuid::new_v4();
    let script = "export default async () => new Promise(() => {})";
    let a = Assignment {
        isolation: Some("L1".into()),
        attempt_id: id,
        job_id: Uuid::new_v4(),
        fencing_token: "3".into(),
        nonce: Uuid::new_v4().to_string(),
        title: "online".into(),
        timeout_ms: 55000,
        lease_token: Uuid::new_v4().to_string(),
        script: script.into(),
        data: json!({}),
        sha256: digest(script),
    };
    let request = json!({"requestId":Uuid::new_v4()}).to_string();
    rt.db.reserve(1, &request).await?;
    rt.db.register(&request, Some(&a)).await?;
    let server = tokio::spawn(lease(listener, id));
    let (stop, rx) = watch::channel(false);
    let child = tokio::spawn(executor::execute(rt.for_attempt(), a.clone(), rx, None));
    owner.executing.insert(id, (stop, child));
    timeout(Duration::from_secs(15), async {
        while !profile::dir(&rt.root, id).join("activation.json").exists() {
            sleep(Duration::from_millis(50)).await;
        }
    })
    .await?;

    // Start the desktop package under a headed device preference, then change
    // it while the package is running. Neither child may inherit later changes.
    owner.rt.headless = false;
    let reply = owner.start_package(package, hash).await?;
    let offline: Uuid = serde_json::from_value(reply["startupId"].clone())?;
    assert!(!owner.rt.headless);
    owner.rt.headless = true;
    timeout(Duration::from_secs(20), async {
        while !owner.executing[&offline].1.is_finished() {
            sleep(Duration::from_millis(50)).await;
        }
    })
    .await?;
    let file = profile::dir(&rt.root, offline).join("report.json");
    fs::write(&file, "preserve this report")?;
    owner.supervise().await?;
    owner.supervise().await?;
    let active = rt.db.active().await?;
    assert_eq!(active.len(), 2);
    let terminal: Value =
        serde_json::from_str(active[1].terminal.as_deref().context("missing stop")?)?;
    assert_eq!(terminal["outcome"], "PASSED");
    assert!(owner.retry.contains_key(&offline));
    assert!(!*owner.executing[&id].0.borrow());
    assert!(
        active[0].heartbeat.is_none(),
        "conflict must arise before renewal"
    );
    timeout(Duration::from_secs(15), server).await???;
    timeout(Duration::from_secs(5), async {
        while rt.db.active().await?[0].heartbeat.is_none() {
            sleep(Duration::from_millis(50)).await;
        }
        Ok::<_, anyhow::Error>(())
    })
    .await??;
    let (signal, child) = owner.executing.remove(&id).unwrap();
    signal.send_replace(true);
    timeout(Duration::from_secs(10), child).await???;
    executor::recover(&rt, &rt.db.active().await?[0], &a).await?;
    let active = rt.db.active().await?;
    let terminal: Value =
        serde_json::from_str(active[0].terminal.as_deref().context("missing stop")?)?;
    assert_eq!(terminal["reason"], "CANCELLED");
    assert_eq!(terminal["proof"]["drained"], true);
    assert_eq!(active[1].phase, "SETTLING");
    assert!(!active[1].released);
    assert_eq!(fs::read_to_string(file)?, "preserve this report");
    Ok(())
}
