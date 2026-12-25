//! Browser authorization is bound to one private verifier and a short-lived loopback listener.
//! The WebView never receives a code, employee bearer, verifier or callback address.
use crate::Result;
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use reqwest::Client;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::time::Duration;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::timeout,
};
use uuid::Uuid;

fn parse(input: &str, port: u16, state: &str) -> Option<String> {
    let mut lines = input.lines();
    let query = lines
        .next()?
        .strip_prefix("GET /callback?")?
        .strip_suffix(" HTTP/1.1")?;
    let hosts = lines
        .filter_map(|line| line.split_once(':'))
        .filter(|(name, _)| name.eq_ignore_ascii_case("host"))
        .map(|(_, host)| host.trim())
        .collect::<Vec<_>>();
    if hosts != [format!("127.0.0.1:{port}")] {
        return None;
    }
    let fields = url::form_urlencoded::parse(query.as_bytes()).collect::<Vec<_>>();
    if fields.len() != 2 || !fields.iter().any(|(k, v)| k == "state" && v == state) {
        return None;
    }
    let code = &fields.iter().find(|(k, _)| k == "code")?.1;
    ((20..=256).contains(&code.len())
        && code
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')))
    .then(|| code.to_string())
}

/// Serve only the embedded page. CSP hashes cover the exact inline blocks after HTML newline normalization.
fn callback_response() -> String {
    let script = include_str!("auth/callback.js").replace("\r\n", "\n");
    let style = include_str!("auth/callback.css").replace("\r\n", "\n");
    let page = format!(
        include_str!("auth/callback.html"),
        script = script,
        style = style
    );
    let script_hash = STANDARD.encode(Sha256::digest(script.as_bytes()));
    let style_hash = STANDARD.encode(Sha256::digest(style.as_bytes()));
    format!(
        "HTTP/1.1 200 OK\r\n\
         Cache-Control: no-store\r\n\
         Referrer-Policy: no-referrer\r\n\
         Content-Type: text/html; charset=utf-8\r\n\
         Content-Security-Policy: default-src 'none'; base-uri 'none'; frame-ancestors 'none'; \
         form-action 'none'; script-src 'sha256-{script_hash}'; style-src 'sha256-{style_hash}'\r\n\
         Connection: close\r\n\r\n{page}"
    )
}

async fn receive(mut stream: TcpStream, port: u16, state: &str) -> Option<String> {
    let mut data = [0u8; 8192];
    let mut size = 0;
    while size < data.len() {
        let count = stream.read(&mut data[size..]).await.ok()?;
        if count == 0 {
            break;
        }
        size += count;
        if data[..size].ends_with(b"\r\n\r\n") {
            let code = parse(std::str::from_utf8(&data[..size]).ok()?, port, state)?;
            stream
                .write_all(callback_response().as_bytes())
                .await
                .ok()?;
            return Some(code);
        }
    }
    None
}

pub async fn authorize(origin: String, client: Client) -> Result<String> {
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|_| "LOGIN_UNAVAILABLE")?;
    let port = listener
        .local_addr()
        .map_err(|_| "LOGIN_UNAVAILABLE")?
        .port();
    let state = Uuid::new_v4().simple().to_string();
    let verifier = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let url = format!("{origin}/login#desktopChallenge={challenge}&state={state}&port={port}");
    open::that_detached(url).map_err(|_| "BROWSER_UNAVAILABLE")?;
    let code = loop {
        let (socket, _) = listener.accept().await.map_err(|_| "LOGIN_UNAVAILABLE")?;
        if let Ok(Some(code)) = timeout(Duration::from_secs(2), receive(socket, port, &state)).await
        {
            break code;
        }
    };
    drop(listener);
    let trace = veriq_telemetry::TraceContext::new();
    let request = client
        .post(format!("{origin}/api/v1/desktop/exchange"))
        .json(&json!({"code":code,"verifier":verifier}));
    let mut response = veriq_telemetry::control_request(&trace, "desktop.oauth", request)
        .await
        .map_err(|_| "LOGIN_UNAVAILABLE")?;
    if !response.status().is_success() {
        return Err("LOGIN_DENIED");
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "INVALID_RESPONSE")? {
        if body.len() + chunk.len() > 16384 {
            return Err("INVALID_RESPONSE");
        }
        body.extend_from_slice(&chunk);
    }
    let value: Value = serde_json::from_slice(&body).map_err(|_| "INVALID_RESPONSE")?;
    value["token"]
        .as_str()
        .filter(|token| !token.is_empty())
        .map(str::to_owned)
        .ok_or("INVALID_RESPONSE")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn callback_limits_content_to_embedded_assets() {
        let response = callback_response();
        let (headers, page) = response.split_once("\r\n\r\n").unwrap();
        assert!(headers.contains("Cache-Control: no-store"));
        assert!(headers.contains("Referrer-Policy: no-referrer"));
        assert!(headers.contains("default-src 'none'"));
        assert!(!headers.contains("unsafe-"));
        for tag in ["script", "style"] {
            let (_, rest) = page.split_once(&format!("<{tag}>")).unwrap();
            let (block, _) = rest.split_once(&format!("</{tag}>")).unwrap();
            let hash = STANDARD.encode(Sha256::digest(block.as_bytes()));
            assert!(headers.contains(&format!("{tag}-src 'sha256-{hash}'")));
        }
        assert!(!page.contains("src="));
        assert!(page.contains("请返回 VeriQ 桌面端"));
        assert!(page.contains("Return to VeriQ Desktop"));
    }

    #[test]
    fn callback_checks_port_state_code_and_duplicates() {
        let code = "a".repeat(32);
        let request =
            format!("GET /callback?code={code}&state=one HTTP/1.1\r\nHost: 127.0.0.1:6000\r\n\r\n");
        assert_eq!(parse(&request, 6000, "one"), Some(code));
        assert!(parse(&request, 6000, "other").is_none());
        assert!(parse(&request, 6001, "one").is_none());
        assert!(
            parse(
                &request.replace("state=one", "state=one&state=one"),
                6000,
                "one"
            )
            .is_none()
        );
        assert!(parse(&request.replace("127.0.0.1", "example.com"), 6000, "one").is_none());
        assert!(parse(&request.replace("GET", "POST"), 6000, "one").is_none());
    }
}
