//! No external network, mailbox or durable test credentials. Generate the private CA
//! and relay key for this test only. Both peers perform actual TLS handshakes.
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use std::{path::Path, process::Command, sync::Arc};
use tokio_rustls::{
    TlsAcceptor,
    rustls::{
        ServerConfig,
        pki_types::{CertificateDer, PrivateKeyDer, pem::PemObject},
    },
};

fn target(port: u16, transport: serde_json::Value) -> Target {
    serde_json::from_value(json!({
        "channel":"SMTP","workspaceId":Uuid::new_v4(),"since":veriq_clock::stamp(OffsetDateTime::now_utc()),
        "host":"127.0.0.1","port":port,"from":"sender@local","to":"receiver@local",
        "transport":transport
    }))
    .unwrap()
}

fn auth() -> serde_json::Value {
    json!({"username":"fixture","passwordEnv":"VERIQ_SMTP_PASSWORD_TEST"})
}

#[test]
fn reject_cleartext_and_unrelated_secret_references() {
    for transport in [
        json!({"security":"none","auth":auth()}),
        json!({"security":"none","caPem":"invalid"}),
        json!({"security":"starttls","auth":{"username":"user","passwordEnv":"VERIQ_DATABASE_URL"}}),
        json!({"security":"tls","auth":{"username":"x\n","passwordEnv":"VERIQ_SMTP_PASSWORD_TEST"}}),
        json!({"security":"tls","caPem":"invalid"}),
    ] {
        assert!(target(25, transport).route().is_err());
    }
    assert!(
        serde_json::from_value::<smtp::Transport>(json!({"security":"tls","password":"raw"}))
            .is_err()
    );
    assert!(
        target(587, json!({"security":"starttls","auth":auth()}))
            .route()
            .is_ok()
    );
}

fn openssl(dir: &Path, args: &str) {
    let status = Command::new("openssl")
        .current_dir(dir)
        .args(args.split_ascii_whitespace())
        .output()
        .unwrap()
        .status;
    assert!(status.success());
}

fn certificates(dir: &Path) -> (TlsAcceptor, String) {
    openssl(
        dir,
        "req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj /CN=TestCA -addext basicConstraints=critical,CA:TRUE -keyout ca.key -out ca.pem",
    );
    openssl(
        dir,
        "req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj /CN=Relay -keyout server.key -out server.csr",
    );
    std::fs::write(
        dir.join("leaf.ext"),
        "subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n",
    )
    .unwrap();
    openssl(
        dir,
        "x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -out server.pem -days 1 -extfile leaf.ext",
    );
    #[expect(deprecated, reason = "Match the production relay TLS provider")]
    let provider = tokio_rustls::rustls::crypto::ring::default_provider();
    let config = ServerConfig::builder_with_provider(Arc::new(provider))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
            vec![CertificateDer::from_pem_file(dir.join("server.pem")).unwrap()],
            PrivateKeyDer::from_pem_file(dir.join("server.key")).unwrap(),
        )
        .unwrap();
    (
        TlsAcceptor::from(Arc::new(config)),
        std::fs::read_to_string(dir.join("ca.pem")).unwrap(),
    )
}

async fn line<T: tokio::io::AsyncRead + Unpin>(reader: &mut BufReader<T>) -> String {
    let mut line = String::new();
    reader.read_line(&mut line).await.unwrap();
    line
}

#[tokio::test]
async fn encrypted_relay() {
    // Isolate the fixture's credential environment from other tests and from real configuration.
    if env::var_os("VERIQ_RELAY_CHILD").is_none() {
        let output = Command::new(env::current_exe().unwrap())
            .env_clear()
            .env("PATH", env::var_os("PATH").unwrap())
            .env("VERIQ_RELAY_CHILD", "1")
            .env("VERIQ_SMTP_PASSWORD_TEST", Uuid::new_v4().to_string())
            .args(["--exact", "tests::relay::encrypted_relay", "--nocapture"])
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
        return;
    }
    let temp = tempfile::tempdir().unwrap();
    let (acceptor, ca) = certificates(temp.path());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    for (security, scenario, want) in [
        ("starttls", "missing-upgrade", Outcome::Dead),
        ("tls", "untrusted", Outcome::Retry),
        ("starttls", "missing-auth", Outcome::Dead),
        ("tls", "denied", Outcome::Dead),
        ("tls", "temporary", Outcome::Retry),
        ("starttls", "accepted", Outcome::Sent),
        ("tls", "accepted", Outcome::Sent),
        ("tls", "lost-ack", Outcome::Unknown),
    ] {
        let mut options = json!({"security":security,"auth":auth()});
        if scenario != "untrusted" {
            options["caPem"] = json!(ca);
        }
        let target = target(port, options);
        target.route().unwrap();
        let notice = event();
        let receiver = async {
            let (mut socket, _) = listener.accept().await.unwrap();
            if security == "starttls" {
                socket.write_all(b"220 ready\r\n").await.unwrap();
                let mut reader = BufReader::new(socket);
                assert_eq!(line(&mut reader).await, "EHLO veriq.local\r\n");
                if scenario == "missing-upgrade" {
                    reader
                        .get_mut()
                        .write_all(b"250-relay\r\n250 AUTH PLAIN\r\n")
                        .await
                        .unwrap();
                    assert!(line(&mut reader).await.is_empty());
                    return;
                }
                reader
                    .get_mut()
                    .write_all(b"250-relay\r\n250-AUTH PLAIN\r\n250 STARTTLS\r\n")
                    .await
                    .unwrap();
                assert_eq!(line(&mut reader).await, "STARTTLS\r\n");
                socket = reader.into_inner();
                socket.write_all(b"220 encrypt\r\n").await.unwrap();
            }
            let secure = acceptor.accept(socket).await;
            if scenario == "untrusted" {
                assert!(secure.is_err());
                return;
            }
            let mut reader = BufReader::new(secure.unwrap());
            if security == "tls" {
                reader.get_mut().write_all(b"220 ready\r\n").await.unwrap();
            }
            assert_eq!(line(&mut reader).await, "EHLO veriq.local\r\n");
            if scenario == "missing-auth" {
                reader
                    .get_mut()
                    .write_all(b"250-relay\r\n250 OK\r\n")
                    .await
                    .unwrap();
                let mut msg = String::new();
                let _ = reader.read_line(&mut msg).await;
                assert!(msg.is_empty());
                return;
            }
            reader
                .get_mut()
                .write_all(b"250-relay\r\n250 Auth Plain\r\n")
                .await
                .unwrap();
            let expected = STANDARD.encode(format!(
                "\0fixture\0{}",
                env::var("VERIQ_SMTP_PASSWORD_TEST").unwrap()
            ));
            assert!(line(&mut reader).await == format!("AUTH PLAIN {expected}\r\n"));
            if matches!(scenario, "temporary" | "denied") {
                let response = if scenario == "denied" {
                    b"535 no\r\n"
                } else {
                    b"454 no\r\n"
                };
                reader.get_mut().write_all(response).await.unwrap();
                return;
            }
            reader.get_mut().write_all(b"235 OK\r\n").await.unwrap();
            for (request, response) in [
                ("MAIL FROM:<sender@local>", "250 OK"),
                ("RCPT TO:<receiver@local>", "250 OK"),
                ("DATA", "354 send"),
            ] {
                assert_eq!(line(&mut reader).await, format!("{request}\r\n"));
                reader
                    .get_mut()
                    .write_all(format!("{response}\r\n").as_bytes())
                    .await
                    .unwrap();
            }
            let mut body = String::new();
            while !body.ends_with("\r\n.\r\n") {
                assert!(reader.read_line(&mut body).await.unwrap() > 0);
            }
            assert!(body.contains(&notice.event_id) && !body.contains(&expected));
            if scenario != "lost-ack" {
                reader.get_mut().write_all(b"250 OK\r\n").await.unwrap();
            }
        };
        let (received, outcome) = tokio::join!(
            tokio::time::timeout(Duration::from_secs(5), receiver),
            target.send(&notice)
        );
        received.unwrap();
        assert_eq!(outcome, want, "{security} {scenario}");
    }
}
