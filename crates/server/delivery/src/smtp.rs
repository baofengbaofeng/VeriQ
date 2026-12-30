//! Trusted SMTP relay. Require verified TLS for all authenticated and non-loopback sessions.
//! Delivery has two decision points. Before transmitting the message a broken session can be discarded.
//! Once transmission starts the remote side may commit independently, so an absent final reply leaves
//! the outcome uncertain. The caller owns any durable state changes and retry schedule.
use sha2::{Digest, Sha256};
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use zeroize::Zeroizing;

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

#[derive(serde::Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Security {
    None,
    StartTls,
    Tls,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Auth {
    username: String,
    password: String,
}

#[derive(serde::Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Transport {
    security: Option<Security>,
    ca_pem: Option<String>,
    auth: Option<Auth>,
}

impl Transport {
    // Use implicit TLS by default for every host except the exact loopback fixture address. Transport
    // selection is made before connecting and cannot be weakened by a relay response.
    fn security(&self, host: &str) -> Security {
        self.security.unwrap_or(if host == "127.0.0.1" {
            Security::None
        } else {
            Security::Tls
        })
    }

    /// Reject incompatible authentication and trust settings before opening a socket. A cleartext
    /// loopback session may carry neither authentication material nor a misleading trust bundle.
    pub(super) fn valid(&self, host: &str) -> bool {
        if self.security(host) == Security::None {
            return host == "127.0.0.1" && self.auth.is_none() && self.ca_pem.is_none();
        }
        if let Some(auth) = &self.auth
            && (auth.username.trim().is_empty()
                || auth.username.len() > 128
                || auth.username.chars().any(char::is_control)
                || auth.password.trim().is_empty()
                || auth.password.chars().any(char::is_control)
                || auth.username.len() + auth.password.len() > 360)
        {
            return false;
        }
        self.ca_pem.is_none() || self.roots().is_ok()
    }

    fn roots(&self) -> Result<RootCertStore> {
        use tokio_rustls::rustls::pki_types::{CertificateDer, pem::PemObject};
        let Some(pem) = &self.ca_pem else {
            return Ok(RootCertStore::from_iter(
                webpki_roots::TLS_SERVER_ROOTS.iter().cloned(),
            ));
        };
        // An explicit trust bundle replaces the public roots for this relay only.
        if pem.len() > 65536 || pem.contains("PRIVATE KEY") {
            return Err(Outcome::Dead);
        }
        let mut roots = RootCertStore::empty();
        for item in CertificateDer::pem_slice_iter(pem.as_bytes()) {
            roots
                .add(item.map_err(|_| Outcome::Dead)?)
                .map_err(|_| Outcome::Dead)?;
        }
        if roots.is_empty() {
            return Err(Outcome::Dead);
        }
        Ok(roots)
    }
}

pub(super) struct Mail<'a> {
    pub workspace: Option<i64>,
    pub subject: &'static str,
    pub event_id: &'a str,
    pub body: &'a str,
}
pub(super) async fn send(
    host: &str,
    port: u16,
    from: &str,
    to: &str,
    event: &Notice,
    transport: &Transport,
) -> Outcome {
    let mail = Mail {
        workspace: Some(event.workspace),
        subject: "VeriQ workspace event",
        event_id: &event.event_id,
        body: &event.body,
    };
    send_mail(host, port, from, to, &mail, transport).await
}
/// Perform one bounded handoff for an already validated envelope. The semaphore covers connection setup,
/// authentication and message acceptance, so slow relays cannot create an unbounded number of sessions.
/// The timeout spans the whole exchange. Consult the submission marker when the future is cancelled
/// because a write can reach the peer even when the local task never observes its completion.
pub(super) async fn send_mail(
    host: &str,
    port: u16,
    from: &str,
    to: &str,
    event: &Mail<'_>,
    transport: &Transport,
) -> Outcome {
    if !transport.valid(host) {
        return Outcome::Dead;
    }
    static OUTBOUND: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(8);
    let Ok(_permit) = OUTBOUND.try_acquire() else {
        return Outcome::Retry;
    };
    // Keep this marker outside the timed future. A timeout drops the future and its session before the
    // caller can inspect which phase was interrupted.
    let mut submitted = false;
    let run = async {
        let key = fingerprint(host, port, from, event, transport);
        let mut session = match checkout(key).await {
            Some(session) => session,
            None => {
                let mut reader = BufReader::new(connect(host, port, transport).await?);
                if transport.security(host) != Security::StartTls {
                    reply(&mut reader, 220, Outcome::Retry).await?;
                }
                // A pre-upgrade EHLO is never trusted inside the TLS session.
                let features = hello(&mut reader).await?;
                // Use only mechanisms advertised on the protected connection. A configured credential
                // must never cause a silent fallback to unauthenticated delivery.
                if let Some(auth) = &transport.auth {
                    if !features.plain {
                        return Err(Outcome::Dead);
                    }
                    authenticate(&mut reader, auth).await?;
                }
                Session {
                    reader,
                    key,
                    created: Instant::now(),
                    idle: Instant::now(),
                }
            }
        };
        exchange(&mut session.reader, from, to, event, &mut submitted).await?;
        // Only a complete 250 response may return the connection to the pool.
        // No awaited operation is allowed after acknowledgement.
        recycle(session);
        Ok(())
    };
    match timeout(Duration::from_secs(15), run).await {
        Ok(Ok(())) => Outcome::Sent,
        Ok(Err(state)) => state,
        Err(_) if submitted => Outcome::Unknown,
        Err(_) => Outcome::Retry,
    }
}

trait Stream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Stream for T {}
type Socket = Box<dyn Stream>;
type Key = [u8; 32];

struct Session {
    reader: BufReader<Socket>,
    key: Key,
    created: Instant,
    idle: Instant,
}

impl Session {
    // A session with unread bytes could apply a response to the wrong envelope. Bound both idle time
    // and absolute lifetime so even a busy relay eventually performs a new handshake.
    fn reusable(&self) -> bool {
        self.reader.buffer().is_empty()
            && self.idle.elapsed() < Duration::from_secs(30)
            && self.created.elapsed() < Duration::from_secs(300)
    }
}

static IDLE: Mutex<Vec<Session>> = Mutex::new(Vec::new());

// Pool connections by the authenticated relay configuration and message context. A changed trust bundle
// or credential must force a new connection even if the destination host is unchanged.
// Length-prefix variable fields to keep adjacent values unambiguous. This key is local to the idle pool
// and is distinct from the durable per-recipient delivery identity.
fn fingerprint(host: &str, port: u16, from: &str, event: &Mail<'_>, transport: &Transport) -> Key {
    let mut h = Sha256::new();
    h.update(port.to_be_bytes());
    h.update([transport.security(host) as u8]);
    h.update(event.workspace.unwrap_or_default().to_be_bytes());
    for value in [
        host,
        from,
        event.subject,
        transport.ca_pem.as_deref().unwrap_or_default(),
        transport
            .auth
            .as_ref()
            .map_or("", |auth| auth.username.as_str()),
        transport
            .auth
            .as_ref()
            .map_or("", |auth| auth.password.as_str()),
    ] {
        h.update((value.len() as u64).to_be_bytes());
        h.update(value.as_bytes());
    }
    h.finalize().into()
}

// Recycling is opportunistic after acceptance. A full pool or failed mutex acquisition must only
// discard the connection. It cannot change an acknowledged delivery into an error.
fn recycle(mut session: Session) {
    session.idle = Instant::now();
    if !session.reusable() {
        return;
    }
    let Ok(mut idle) = IDLE.lock() else { return };
    idle.retain(Session::reusable);
    if idle.len() >= 8 || idle.iter().filter(|other| other.key == session.key).count() >= 2 {
        return;
    }
    idle.push(session);
    static CLEANER: Mutex<Option<tokio::task::JoinHandle<()>>> = Mutex::new(None);
    let Ok(mut cleaner) = CLEANER.lock() else {
        return;
    };
    if cleaner.as_ref().is_none_or(|task| task.is_finished()) {
        *cleaner = Some(tokio::spawn(async {
            loop {
                tokio::time::sleep(Duration::from_secs(15)).await;
                if let Ok(mut idle) = IDLE.lock() {
                    idle.retain(Session::reusable);
                }
            }
        }));
    }
}

async fn checkout(key: Key) -> Option<Session> {
    // Remove the session under the mutex and release it before probing the network. A stalled relay
    // must not hold up checkout or return of unrelated connections.
    let mut session = {
        let mut idle = IDLE.lock().ok()?;
        let i = idle.iter().rposition(|s| s.key == key && s.reusable())?;
        idle.swap_remove(i)
    };
    // Reconnect only before sending a new envelope. Never replay DATA.
    timeout(Duration::from_secs(1), async {
        command(&mut session.reader, b"RSET\r\n").await?;
        reply(&mut session.reader, 250, Outcome::Retry).await
    })
    .await
    .ok()?
    .ok()?;
    session.reader.buffer().is_empty().then_some(session)
}

// Start TLS according to the configured transport. For an explicit upgrade the initial greeting and
// negotiation happen here, whereas an implicit TLS greeting belongs to the caller after the handshake.
async fn connect(host: &str, port: u16, transport: &Transport) -> Result<Socket> {
    let socket = TcpStream::connect((host, port))
        .await
        .map_err(|_| Outcome::Retry)?;
    let mode = transport.security(host);
    if mode == Security::None {
        return Ok(Box::new(socket));
    }
    let roots = transport.roots()?;
    let provider = tokio_rustls::rustls::crypto::CryptoProvider::get_default()
        .cloned()
        .unwrap_or_else(|| {
            #[expect(
                deprecated,
                reason = "Use the same ring provider as reqwest and sqlx unless the \
                        installation selects another provider"
            )]
            let provider = tokio_rustls::rustls::crypto::ring::default_provider();
            Arc::new(provider)
        });
    let config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|_| Outcome::Dead)?
        .with_root_certificates(roots)
        .with_no_client_auth();
    let server = ServerName::try_from(host.to_owned()).map_err(|_| Outcome::Dead)?;
    let socket = if mode == Security::StartTls {
        let mut reader = BufReader::new(socket);
        reply(&mut reader, 220, Outcome::Retry).await?;
        if !hello(&mut reader).await?.upgrade {
            return Err(Outcome::Dead);
        }
        command(&mut reader, b"STARTTLS\r\n").await?;
        reply(&mut reader, 220, Outcome::Retry).await?;
        if !reader.buffer().is_empty() {
            return Err(Outcome::Dead);
        }
        reader.into_inner()
    } else {
        socket
    };
    let stream = TlsConnector::from(Arc::new(config))
        .connect(server, socket)
        .await
        .map_err(|_| Outcome::Retry)?;
    Ok(Box::new(stream))
}

#[derive(Default)]
struct Features {
    upgrade: bool,
    plain: bool,
}

// Read a bounded SMTP reply including continuation lines. The caller supplies the outcome for a missing
// or malformed reply because only the caller knows whether message submission has begun.
// An explicit temporary or permanent negative reply is a decision by the relay. Treat it separately
// from a broken connection even when it arrives after the message body.
async fn reply<S: AsyncRead + Unpin>(
    reader: &mut BufReader<S>,
    want: u16,
    lost: Outcome,
) -> Result<Features> {
    let mut features = Features::default();
    for _ in 0..32 {
        let mut line = Vec::new();
        let n = (&mut *reader)
            .take(513)
            .read_until(b'\n', &mut line)
            .await
            .map_err(|_| lost)?;
        if !(5..=512).contains(&n)
            || !line.ends_with(b"\r\n")
            || !line[..3].iter().all(u8::is_ascii_digit)
        {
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
        if code != want || !(n == 5 || matches!(line[3], b'-' | b' ')) {
            return Err(lost);
        }
        if n > 5 {
            // Parse extension names as complete fields. Text containing the name of a capability inside
            // an unrelated diagnostic does not advertise that capability.
            let mut fields = line[4..n - 2]
                .split(u8::is_ascii_whitespace)
                .filter(|s| !s.is_empty());
            if let Some(key) = fields.next() {
                features.upgrade |= key.eq_ignore_ascii_case(b"STARTTLS");
                features.plain |= key.eq_ignore_ascii_case(b"AUTH")
                    && fields.any(|v| v.eq_ignore_ascii_case(b"PLAIN"));
            }
        }
        if line[3] != b'-' {
            return Ok(features);
        }
    }
    Err(lost)
}

async fn command<S: AsyncRead + AsyncWrite + Unpin>(
    reader: &mut BufReader<S>,
    line: &[u8],
) -> Result<()> {
    reader
        .get_mut()
        .write_all(line)
        .await
        .map_err(|_| Outcome::Retry)?;
    reader.get_mut().flush().await.map_err(|_| Outcome::Retry)
}

async fn hello<S: AsyncRead + AsyncWrite + Unpin>(reader: &mut BufReader<S>) -> Result<Features> {
    command(reader, b"EHLO veriq.local\r\n").await?;
    reply(reader, 250, Outcome::Retry).await
}

async fn authenticate<S: AsyncRead + AsyncWrite + Unpin>(
    reader: &mut BufReader<S>,
    auth: &Auth,
) -> Result<()> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let data = Zeroizing::new(format!("\0{}\0{}", auth.username, auth.password));
    let mut line = Zeroizing::new(String::with_capacity(512));
    line.push_str("AUTH PLAIN ");
    STANDARD.encode_string(data.as_bytes(), &mut line);
    line.push_str("\r\n");
    command(reader, line.as_bytes()).await?;
    reply(reader, 235, Outcome::Retry).await?;
    Ok(())
}

// Begin each delivery with a new envelope, even on an authenticated pooled connection. No message
// content is transmitted until the relay explicitly invites the DATA body.
async fn exchange(
    reader: &mut BufReader<Socket>,
    from: &str,
    to: &str,
    n: &Mail<'_>,
    submitted: &mut bool,
) -> Result<()> {
    for (line, code) in [
        (format!("MAIL FROM:<{from}>"), 250),
        (format!("RCPT TO:<{to}>"), 250),
        ("DATA".to_owned(), 354),
    ] {
        command(reader, format!("{line}\r\n").as_bytes()).await?;
        reply(reader, code, Outcome::Retry).await?;
    }
    let message = format!(
        "From: {from}\r\nTo: {to}\r\nDate: {}\r\nMessage-ID: <{}@veriq.local>\r\nSubject: {}\r\nContent-Type: \
                text/plain; charset=utf-8\r\n\r\n{}\r\n.\r\n",
        time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc2822)
            .expect("SMTP Date"),
        n.event_id,
        n.subject,
        n.body
    );
    // Set the marker before awaiting the write. A timeout while flushing the final delimiter can occur
    // after the peer has consumed it. Only a definitive response can resolve that uncertainty.
    *submitted = true;
    command(reader, message.as_bytes())
        .await
        .map_err(|_| Outcome::Unknown)?;
    reply(reader, 250, Outcome::Unknown).await?;
    // No network wait after the definitive acceptance. Even a stalled QUIT must
    // never turn an acknowledged delivery into a retry or ambiguous outcome.
    Ok(())
}
