use super::*;
use sqlx::query_scalar;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpListener,
};

fn event() -> Notice {
    Notice {
        id: 1,
        workspace: 3,
        attempt: 1,
        event_id: Uuid::new_v4().to_string(),
        body: "{\"operation\":\"run.started\"}".into(),
    }
}

#[test]
fn targets_are_opt_in_and_reject_credentials_or_injected_fields() {
    let mut config = json!({
        "channel": "WEBHOOK",
        "workspaceId": Uuid::new_v4(),
        "since": veriq_clock::stamp(OffsetDateTime::now_utc()),
        "secret": "x".repeat(32)
    });
    for url in [
        "http://example.org/",
        "https://user:secret@example.org/",
        "https://example.org/?secret=bad",
        "ftp://localhost/",
    ] {
        config["url"] = json!(url);
        assert!(
            serde_json::from_value::<Target>(config.clone())
                .unwrap()
                .route()
                .is_err()
        );
    }
    config["url"] = json!("https://example.org/hook");
    assert!(
        serde_json::from_value::<Target>(config.clone())
            .unwrap()
            .route()
            .is_ok()
    );
    config["redirect"] = json!(true);
    assert!(serde_json::from_value::<Target>(config).is_err());
    for address in [
        "a@example.test\r\nBcc:secret@example.test",
        "a@b@c",
        "<a@b>",
        "@localhost",
        "user@@",
    ] {
        assert!(!smtp::mailbox(address));
    }
}

#[tokio::test]
async fn signed_webhook_distinguishes_rejection_from_lost_acknowledgement() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/events", listener.local_addr().unwrap());
    let notice = event();
    let secret = "a".repeat(32);
    for (status, want) in [
        (204, Outcome::Sent),
        (302, Outcome::Dead),
        (429, Outcome::Retry),
        (503, Outcome::Retry),
        (0, Outcome::Unknown),
    ] {
        let receiver = async {
            let (socket, _) = listener.accept().await.unwrap();
            let mut socket = BufReader::new(socket);
            let mut lines = String::new();
            while !lines.ends_with("\r\n\r\n") {
                assert!(socket.read_line(&mut lines).await.unwrap() > 0);
            }
            assert!(lines.contains(&format!("idempotency-key: {}", notice.event_id)));
            let mut body = vec![0; notice.body.len()];
            socket.read_exact(&mut body).await.unwrap();
            let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
            mac.update(&body);
            assert!(lines.contains(&format!(
                "x-veriq-signature: sha256={}",
                hex::encode(mac.finalize().into_bytes())
            )));
            if status != 0 {
                socket
                    .get_mut()
                    .write_all(
                        format!(
                            "HTTP/1.1 {status} Test\r\nLocation: {url}\r\nContent-Length: 0\r\n\r\n"
                        )
                        .as_bytes(),
                    )
                    .await
                    .unwrap();
            }
        };
        let (_, outcome) = tokio::join!(receiver, webhook(&url, &secret, &notice));
        assert_eq!(outcome, want);
    }
}

#[tokio::test]
async fn smtp_requires_final_acceptance() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let notice = event();
    let transport = smtp::Transport::default();
    for (status, want) in [
        (250, Outcome::Sent),
        (450, Outcome::Retry),
        (550, Outcome::Dead),
        (0, Outcome::Unknown),
    ] {
        let receiver = async {
            let (socket, _) = listener.accept().await.unwrap();
            let mut socket = BufReader::new(socket);
            socket.get_mut().write_all(b"220 hello\r\n").await.unwrap();
            for (command, reply) in [
                ("EHLO veriq.local", "250-hello\r\n250 OK"),
                ("MAIL FROM:<from@local>", "250 OK"),
                ("RCPT TO:<to@local>", "250 OK"),
                ("DATA", "354 ready"),
            ] {
                let mut line = String::new();
                socket.read_line(&mut line).await.unwrap();
                assert_eq!(line.trim_end(), command);
                socket
                    .get_mut()
                    .write_all(format!("{reply}\r\n").as_bytes())
                    .await
                    .unwrap();
            }
            let mut message = String::new();
            while !message.ends_with("\r\n.\r\n") {
                assert!(socket.read_line(&mut message).await.unwrap() > 0);
            }
            assert!(message.contains(&format!("<{}@veriq.local>", notice.event_id)));
            if status != 0 {
                socket
                    .get_mut()
                    .write_all(format!("{status} result\r\n").as_bytes())
                    .await
                    .unwrap();
            }
        };
        let (_, result) = tokio::join!(
            receiver,
            smtp::send(
                "127.0.0.1",
                port,
                "from@local",
                "to@local",
                &notice,
                &transport
            )
        );
        assert_eq!(result, want);
    }
}

#[tokio::test]
#[ignore = "requires migrated disposable VERIQ_TEST_DATABASE_URL"]
async fn concurrent_claims_fence_retries_and_audit_expiry() {
    let url = env::var("VERIQ_TEST_DATABASE_URL").unwrap();
    assert!(url.ends_with("_test"));
    let pool = MySqlPool::connect(&url).await.unwrap();
    let wid = Uuid::new_v4();
    let w = query("INSERT INTO veriq_workspaces(public_id,name) VALUES(?,'Delivery test')")
        .bind(wid.to_string())
        .execute(&pool)
        .await
        .unwrap()
        .last_insert_id();
    let eid = query(
        "INSERT INTO veriq_audit_events(workspace_id,public_id,actor,operation,request_key,target)
        VALUES(?,UUID(),'private','run.completed','private','private')",
    )
    .bind(w)
    .execute(&pool)
    .await
    .unwrap()
    .last_insert_id();
    query("INSERT INTO veriq_outbox(workspace_id,event_id,topic,state,next_at) VALUES(?,?,'workspace','PENDING',\
            UTC_TIMESTAMP(6))")
        .bind(w).bind(eid).execute(&pool).await.unwrap();
    let route = Route {
        workspace: wid,
        channel: "WEBHOOK",
        since: OffsetDateTime::UNIX_EPOCH,
        fingerprint: vec![1; 32],
    };
    assert!(claim(&pool, &route).await.unwrap().is_none());
    query("UPDATE veriq_outbox SET state='SENT' WHERE workspace_id=?")
        .bind(w)
        .execute(&pool)
        .await
        .unwrap();
    let (one, two) = tokio::join!(claim(&pool, &route), claim(&pool, &route));
    let mut attempts: Vec<_> = [one.unwrap(), two.unwrap()].into_iter().flatten().collect();
    assert_eq!(attempts.len(), 1);
    let first = attempts.pop().unwrap();
    assert!(!first.body.contains("private"));
    finish(&pool, &first, Outcome::Retry).await.unwrap();
    assert!(claim(&pool, &route).await.unwrap().is_none());
    for i in 2..=5 {
        query("UPDATE veriq_deliveries SET next_at=UTC_TIMESTAMP(6) WHERE id=?")
            .bind(first.id)
            .execute(&pool)
            .await
            .unwrap();
        let n = claim(&pool, &route).await.unwrap().unwrap();
        assert_eq!(n.attempt, i);
        finish(&pool, &first, Outcome::Sent).await.unwrap();
        finish(&pool, &n, Outcome::Retry).await.unwrap();
    }
    let state: String = query_scalar("SELECT state FROM veriq_deliveries WHERE id=?")
        .bind(first.id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(state, "DEAD");
    assert!(claim(&pool, &route).await.unwrap().is_none());
    let route = Route {
        fingerprint: vec![2; 32],
        ..route
    };
    let late = claim(&pool, &route).await.unwrap().unwrap();
    query("UPDATE veriq_deliveries SET next_at=UTC_TIMESTAMP(6) WHERE id=?")
        .bind(late.id)
        .execute(&pool)
        .await
        .unwrap();
    assert!(expire(&pool).await.unwrap());
    finish(&pool, &late, Outcome::Sent).await.unwrap();
    assert!(claim(&pool, &route).await.unwrap().is_none());
    let facts: i64 = query_scalar(
        "SELECT COUNT(*) FROM veriq_audit_events WHERE workspace_id=? AND operation IN \
            ('delivery.UNKNOWN','delivery.DEAD')",
    )
    .bind(w)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(facts, 2);

    // Exercise the full worker path with a third recipient. The receiver drops the response
    // after reading the signed event. A second poll must leave this delivery quarantined.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let targets = [Target::Webhook {
        workspace_id: wid,
        since: OffsetDateTime::UNIX_EPOCH,
        url: format!("http://{}/event", listener.local_addr().unwrap()),
        secret: "z".repeat(32),
    }];
    let receiver = async {
        let (socket, _) = listener.accept().await.unwrap();
        let mut socket = BufReader::new(socket);
        let mut head = String::new();
        while !head.ends_with("\r\n\r\n") {
            assert!(socket.read_line(&mut head).await.unwrap() > 0);
        }
        let mut received = vec![0; first.body.len()];
        socket.read_exact(&mut received).await.unwrap();
        assert_eq!(received, first.body.as_bytes());
    };
    let (sent, ()) = tokio::time::timeout(std::time::Duration::from_secs(20), async {
        tokio::join!(process(&pool, &targets), receiver)
    })
    .await
    .unwrap();
    assert!(sent.unwrap());
    assert!(!process(&pool, &targets).await.unwrap());
    let unknown: i64 = query_scalar(
        "SELECT COUNT(*) FROM veriq_deliveries WHERE workspace_id=? AND state='UNKNOWN'",
    )
    .bind(w)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(unknown, 2);
}

#[cfg(target_os = "linux")]
mod relay;

#[tokio::test]
async fn acknowledged_mail_reuses_only_a_reset_session_in_the_same_workspace() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let transport = smtp::Transport::default();
    let receiver = async {
        let mut active = Vec::new();
        for deliveries in [2, 1] {
            let (socket, _) = listener.accept().await.unwrap();
            let mut reader = BufReader::new(socket);
            reader.get_mut().write_all(b"220 relay\r\n").await.unwrap();
            for n in 0..deliveries {
                for (want, reply) in [
                    (if n == 0 { "EHLO veriq.local" } else { "RSET" }, "250 ok"),
                    ("MAIL FROM:<from@local>", "250 ok"),
                    ("RCPT TO:<to@local>", "250 ok"),
                    ("DATA", "354 send"),
                ] {
                    let mut command = String::new();
                    reader.read_line(&mut command).await.unwrap();
                    assert_eq!(command.trim_end(), want);
                    reader
                        .get_mut()
                        .write_all(format!("{reply}\r\n").as_bytes())
                        .await
                        .unwrap();
                }
                let mut msg = String::new();
                while !msg.ends_with("\r\n.\r\n") {
                    assert!(reader.read_line(&mut msg).await.unwrap() > 0);
                }
                reader
                    .get_mut()
                    .write_all(b"250 accepted\r\n")
                    .await
                    .unwrap();
            }
            // The previous session remains open while the second workspace connects.
            active.push(reader);
        }
    };
    let sends = async {
        for workspace in [3, 3, 4] {
            let notice = Notice {
                workspace,
                ..event()
            };
            let result = smtp::send(
                "127.0.0.1",
                port,
                "from@local",
                "to@local",
                &notice,
                &transport,
            )
            .await;
            assert_eq!(result, Outcome::Sent);
        }
    };
    tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(receiver, sends)
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn webhook_reuses_a_stream_and_signs_each_delivery_independently() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/hook", listener.local_addr().unwrap());
    let secrets = ["a".repeat(32), "b".repeat(32)];
    let receiver = async {
        let (socket, _) = listener.accept().await.unwrap();
        let mut reader = BufReader::new(socket);
        for secret in &secrets {
            let mut headers = String::new();
            while !headers.ends_with("\r\n\r\n") {
                assert!(reader.read_line(&mut headers).await.unwrap() > 0);
            }
            let mut body = vec![0; event().body.len()];
            reader.read_exact(&mut body).await.unwrap();
            let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
            mac.update(&body);
            assert!(headers.contains(&format!(
                "x-veriq-signature: sha256={}",
                hex::encode(mac.finalize().into_bytes())
            )));
            reader
                .get_mut()
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                .await
                .unwrap();
        }
    };
    let sends = async {
        for secret in &secrets {
            assert_eq!(webhook(&url, secret, &event()).await, Outcome::Sent);
        }
    };
    tokio::time::timeout(Duration::from_secs(5), async {
        tokio::join!(receiver, sends)
    })
    .await
    .unwrap();
}
