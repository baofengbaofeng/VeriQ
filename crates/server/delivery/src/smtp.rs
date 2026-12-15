//! Trusted SMTP relay. Implicit TLS off-host, plain TCP only for an installation's loopback relay.
use std::{sync::Arc, time::Duration};

use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    net::TcpStream,
    time::timeout,
};
use tokio_rustls::{
    TlsConnector,
    rustls::{ClientConfig, RootCertStore, pki_types::ServerName},
};

use super::{Notice, Outcome};

pub(super) fn valid_host(name: &str) -> bool {
    name.len() <= 253
        && name.split('.').all(|s| {
            !s.is_empty()
                && s.len() <= 63
                && !s.starts_with('-')
                && !s.ends_with('-')
                && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

pub(super) fn mailbox(address: &str) -> bool {
    let Some((local, domain)) = address.split_once('@') else {
        return false;
    };
    !local.is_empty()
        && local.len() <= 64
        && address.len() <= 254
        && valid_host(domain)
        && !local.starts_with('.')
        && !local.ends_with('.')
        && !local.contains("..")
        && local
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._+-".contains(&b))
}

type Result<T> = std::result::Result<T, Outcome>;

pub(super) async fn send(host: &str, port: u16, from: &str, to: &str, event: &Notice) -> Outcome {
    let mut submitted = false;
    let run = async {
        let socket = TcpStream::connect((host, port))
            .await
            .map_err(|_| Outcome::Retry)?;
        if host == "127.0.0.1" {
            return exchange(socket, from, to, event, &mut submitted).await;
        }
        let roots = RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        let provider = tokio_rustls::rustls::crypto::CryptoProvider::get_default()
            .cloned()
            .unwrap_or_else(|| {
                #[expect(deprecated, reason = "Use the same ring provider as reqwest and sqlx unless the installation selects another provider")]
                let provider = tokio_rustls::rustls::crypto::ring::default_provider();
                Arc::new(provider)
            });
        let config = ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .map_err(|_| Outcome::Dead)?
            .with_root_certificates(roots)
            .with_no_client_auth();
        let server = ServerName::try_from(host.to_owned()).map_err(|_| Outcome::Dead)?;
        let stream = TlsConnector::from(Arc::new(config))
            .connect(server, socket)
            .await
            .map_err(|_| Outcome::Retry)?;
        exchange(stream, from, to, event, &mut submitted).await
    };
    match timeout(Duration::from_secs(15), run).await {
        Ok(Ok(())) => Outcome::Sent,
        Ok(Err(state)) => state,
        Err(_) if submitted => Outcome::Unknown,
        Err(_) => Outcome::Retry,
    }
}

async fn reply<S: AsyncRead + Unpin>(
    reader: &mut BufReader<S>,
    want: u16,
    lost: Outcome,
) -> Result<()> {
    for _ in 0..32 {
        let mut line = Vec::new();
        let n = (&mut *reader)
            .take(513)
            .read_until(b'\n', &mut line)
            .await
            .map_err(|_| lost)?;
        if !(5..=512).contains(&n) || !line.ends_with(b"\r\n") {
            return Err(lost);
        }
        let code = std::str::from_utf8(&line[..3])
            .ok()
            .and_then(|v| v.parse::<u16>().ok())
            .ok_or(lost)?;
        if (400..500).contains(&code) {
            return Err(Outcome::Retry);
        }
        if (500..600).contains(&code) {
            return Err(Outcome::Dead);
        }
        if code != want {
            return Err(lost);
        }
        if line[3] != b'-' {
            return Ok(());
        }
    }
    Err(lost)
}

async fn exchange<S: AsyncRead + AsyncWrite + Unpin>(
    socket: S,
    from: &str,
    to: &str,
    n: &Notice,
    submitted: &mut bool,
) -> Result<()> {
    let mut reader = BufReader::new(socket);
    reply(&mut reader, 220, Outcome::Retry).await?;
    for (line, code) in [
        ("EHLO veriq.local".to_owned(), 250),
        (format!("MAIL FROM:<{from}>"), 250),
        (format!("RCPT TO:<{to}>"), 250),
        ("DATA".to_owned(), 354),
    ] {
        reader
            .get_mut()
            .write_all(format!("{line}\r\n").as_bytes())
            .await
            .map_err(|_| Outcome::Retry)?;
        reply(&mut reader, code, Outcome::Retry).await?;
    }
    let message = format!(
        "From: {from}\r\nTo: {to}\r\nDate: {}\r\nMessage-ID: <{}@veriq.local>\r\nSubject: VeriQ workspace event\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n{}\r\n.\r\n",
        chrono::Utc::now().to_rfc2822(),
        n.event_id,
        n.body
    );
    *submitted = true;
    reader
        .get_mut()
        .write_all(message.as_bytes())
        .await
        .map_err(|_| Outcome::Unknown)?;
    reply(&mut reader, 250, Outcome::Unknown).await?;
    let _ = reader.get_mut().write_all(b"QUIT\r\n").await;
    Ok(())
}
