//! Each Playwright viewer owns a short-lived IPv4 loopback listener. No
//! filesystem routes, redirects, ambient credentials or renderer-supplied URLs.
use super::Result;
use http_body_util::Full;
use hyper::{
    Request, Response,
    body::{Bytes, Incoming},
    server::conn::http1,
    service::service_fn,
};
use hyper_util::rt::TokioIo;
use serde::Deserialize;
use std::{
    convert::Infallible,
    sync::{Arc, Mutex},
    time::Duration,
};
use tauri::{
    AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
    webview::NewWindowResponse,
};
use tokio::{net::TcpListener, sync::oneshot, task::JoinSet, time::timeout};
use uuid::Uuid;

const INVALID: &str = "TRACE_VIEWER_INVALID";
const POLICY: &str = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' \
        'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' blob:; frame-src \
        'self' data:; frame-ancestors 'self'; worker-src 'self' blob:; manifest-src 'self'; base-uri 'none'; \
        form-action 'none'";
const BOOT: &str = "<!doctype html><meta charset=\"utf-8\"><title>Playwright Trace</title>
<style>body{margin:0}iframe{display:block;width:100vw;height:100vh;border:0}</style>
<script src=\"./bridge.js\"></script><iframe title=\"Playwright Trace\" sandbox=\"allow-scripts \
        allow-same-origin\" src=\"./trace-viewer/index.html\"></iframe>";
const BRIDGE: &str = r#"
async function receive(event) {
    const target=document.querySelector('iframe')?.contentWindow;
    if (!target || event.source!==target || event.origin!==location.origin || event.data?.method!=='ready') return;
    window.removeEventListener('message', receive);
    const response=await fetch('./evidence',{credentials:'omit',cache:'no-store',headers:{'X-VeriQ-Viewer':'1'}});
    if(!response.ok) return;
    target.postMessage({method:'veriq-trace-preferences',preferences:PREFERENCES},location.origin);
    target.postMessage({method:'load',params:{trace:await response.blob()}},location.origin);
    await fetch('./delivered',{credentials:'omit',cache:'no-store',headers:{'X-VeriQ-Viewer':'1'}});
}
window.addEventListener('message',receive);
"#;
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Preferences {
    language: String,
    theme: String,
}
impl Preferences {
    pub fn check(&self) -> Result<()> {
        if matches!(self.language.as_str(), "zh" | "en")
            && matches!(self.theme.as_str(), "dark" | "light")
        {
            Ok(())
        } else {
            Err(INVALID)
        }
    }
}
struct Source {
    authority: String,
    prefix: String,
    bridge: Bytes,
    data: Mutex<Option<Bytes>>,
    ready: Mutex<Option<oneshot::Sender<()>>>,
}
fn asset_type(name: &str) -> Option<&'static str> {
    if !name.split('/').all(|s| {
        !s.is_empty()
            && !s.starts_with('.')
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-.".contains(&b))
    }) {
        return None;
    }
    Some(match name.rsplit_once('.')?.1 {
        "js" => "text/javascript; charset=utf-8",
        "html" => "text/html; charset=utf-8",
        "svg" => "image/svg+xml",
        "css" => "text/css; charset=utf-8",
        "ttf" => "font/ttf",
        "webmanifest" => "application/manifest+json",
        _ => return None,
    })
}
impl Source {
    fn get<B>(
        &self,
        req: &Request<B>,
        read: impl FnOnce(String) -> Option<Bytes>,
    ) -> Option<(&'static str, Bytes)> {
        if req.method() != "GET"
            || req.uri().query().is_some()
            || req.uri().authority().is_some()
            || req.headers().get("host")?.to_str().ok()? != self.authority
            || req
                .headers()
                .get("origin")
                .is_some_and(|origin| origin != format!("http://{}", self.authority).as_str())
            || req.headers().contains_key("transfer-encoding")
            || req.headers().contains_key("content-length")
        {
            return None;
        }
        let path = req.uri().path().strip_prefix(&self.prefix)?;
        match path {
            "index.html" => Some((
                "text/html; charset=utf-8",
                Bytes::from_static(BOOT.as_bytes()),
            )),
            "bridge.js" => Some(("text/javascript; charset=utf-8", self.bridge.clone())),
            "evidence" | "delivered" if req.headers().get("x-veriq-viewer")? == "1" => {
                let mut copy = self.data.lock().ok()?;
                if path == "evidence" {
                    return Some(("application/zip", copy.take()?));
                }
                if copy.is_some() {
                    return None;
                }
                let _ = self.ready.lock().ok()?.take()?.send(());
                Some(("text/plain", Bytes::new()))
            }
            _ => {
                let name = path.strip_prefix("trace-viewer/")?;
                let mime = asset_type(name)?;
                let key = format!("/native-viewer/{name}.bin");
                Some((mime, read(key)?))
            }
        }
    }
    fn serve(&self, app: &AppHandle, req: Request<Incoming>) -> Response<Full<Bytes>> {
        let Some((mime, bytes)) = self.get(&req, |key| {
            let assets = app.asset_resolver();
            if !assets.iter().any(|(path, _)| path == key) {
                return None;
            }
            Some(Bytes::copy_from_slice(assets.get(key)?.bytes()))
        }) else {
            return Response::builder()
                .status(404)
                .body(Full::default())
                .unwrap_or_default();
        };
        let mut response = Response::builder()
            .header("content-type", mime)
            .header("cache-control", "no-store")
            .header("x-content-type-options", "nosniff")
            .header("cross-origin-resource-policy", "same-origin")
            .header("referrer-policy", "no-referrer")
            .header(
                "permissions-policy",
                "camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=()",
            );
        if mime.starts_with("text/html") || mime.starts_with("text/javascript") {
            response = response.header("content-security-policy", POLICY);
        }
        response.body(Full::new(bytes)).unwrap_or_default()
    }
}

async fn listen(app: AppHandle, listener: TcpListener, source: Arc<Source>) {
    let mut sockets = JoinSet::new();
    loop {
        tokio::select! {
            _=sockets.join_next(),if !sockets.is_empty()=>{},
            accepted=listener.accept(),if sockets.len()<8=>{
                let Ok((socket,_))=accepted else{break};
                let app=app.clone();
                let source=source.clone();
                sockets.spawn(async move{
                    let handler=service_fn(move|req|{
                        let response=source.serve(&app,req);
                        async move {Ok::<_,Infallible>(response)}
                    });
                    let connection=http1::Builder::new().max_buf_size(16384)
                        .serve_connection(TokioIo::new(socket),handler);
                    let _=timeout(Duration::from_secs(30),connection).await;
                });
            }
        }
    }
}

pub async fn create(
    window: &WebviewWindow,
    bytes: Vec<u8>,
    prefs: &Preferences,
) -> Result<WebviewWindow> {
    prefs.check()?;
    if !bytes.starts_with(b"PK\x03\x04") {
        return Err(INVALID);
    }
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|_| INVALID)?;
    let authority = listener.local_addr().map_err(|_| INVALID)?.to_string();
    let prefix = format!("/{}/", Uuid::new_v4().simple());
    let url =
        url::Url::parse(&format!("http://{authority}{prefix}index.html")).map_err(|_| INVALID)?;
    let (sent, ready) = oneshot::channel();
    let preferences = serde_json::json!({"language":prefs.language,"theme":prefs.theme});
    let bridge = BRIDGE.replace("PREFERENCES", &preferences.to_string());
    // The native integration probe confirms the viewer parsed the real
    // archive and applied the requested theme before acknowledging delivery.
    #[cfg(all(test, feature = "log-probe"))]
    let bridge = bridge.replace(
        "await fetch('./delivered'",
        "
        for(let i=0;i<100;i++){
            if(target.document.querySelector('.action-title-method') && \
            target.document.documentElement.classList.contains('dark-mode')) break;
            await new Promise(resolve=>setTimeout(resolve,100));
        }
        if(!target.document.querySelector('.action-title-method') || \
            !target.document.documentElement.classList.contains('dark-mode')) return;
        await fetch('./delivered'",
    );
    let source = Arc::new(Source {
        authority,
        prefix: prefix.clone(),
        bridge: bridge.into(),
        data: Mutex::new(Some(bytes.into())),
        ready: Mutex::new(Some(sent)),
    });
    let viewer = WebviewWindowBuilder::new(
        window.app_handle(),
        format!("trace-{}", Uuid::new_v4()),
        WebviewUrl::External(url.clone()),
    )
    .inner_size(1280., 800.)
    .title("Playwright Trace")
    .incognito(true)
    .visible(false)
    .devtools(false)
    .disable_drag_drop_handler()
    .on_new_window(|_, _| NewWindowResponse::Deny)
    .on_download(|_, _| false)
    .on_navigation(move |target| {
        *target == url
            || (target.origin() == url.origin()
                && target.path().starts_with(&format!("{prefix}trace-viewer/")))
    })
    .build()
    .map_err(|_| INVALID)?;
    let (stop, closed) = oneshot::channel();
    let stop = Mutex::new(Some(stop));
    viewer.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed)
            && let Ok(mut guard) = stop.lock()
            && let Some(tx) = guard.take()
        {
            let _ = tx.send(());
        }
    });
    let handle = viewer.clone();
    let app = window.app_handle().clone();
    tokio::spawn(async move {
        tokio::select! {
            _=closed=>{},
            _=timeout(Duration::from_secs(900),listen(app,listener,source))=>{let _=handle.destroy();}
        }
    });
    if !matches!(timeout(Duration::from_secs(20), ready).await, Ok(Ok(()))) {
        let _ = viewer.destroy();
        return Err(INVALID);
    }
    Ok(viewer)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn trace_is_delivered_once_to_its_own_window() {
        let (sent, mut ready) = oneshot::channel();
        let source = Source {
            authority: "127.0.0.1:8888".into(),
            prefix: "/window/".into(),
            bridge: Bytes::new(),
            data: Mutex::new(Some(Bytes::from_static(b"test-only"))),
            ready: Mutex::new(Some(sent)),
        };
        let get = |path: &str, host: &str, origin: &str, header: &str| {
            let req = Request::builder()
                .uri(path)
                .header("host", host)
                .header("origin", origin)
                .header("x-veriq-viewer", header)
                .body(())
                .unwrap();
            source.get(&req, |_| panic!("unexpected asset"))
        };
        let host = source.authority.as_str();
        let origin = "http://127.0.0.1:8888";
        for path in [
            "/other/evidence",
            "/window/delivered",
            "/window/trace-viewer/../x.js",
            "/window/trace-viewer/%2e%2e/index.html",
            "/window/evidence?path=other",
        ] {
            assert!(get(path, host, origin, "1").is_none());
        }
        let path = "/window/evidence";
        assert!(get(path, "localhost", origin, "1").is_none());
        assert!(get(path, host, "http://127.0.0.1:9999", "1").is_none());
        assert!(get(path, host, origin, "0").is_none());
        assert_eq!(get(path, host, origin, "1").unwrap().1, "test-only");
        assert!(get(path, host, origin, "1").is_none());
        assert!(ready.try_recv().is_err());
        assert!(get("/window/delivered", host, origin, "1").is_some());
        assert!(ready.try_recv().is_ok());
        assert!(get("/window/delivered", host, origin, "1").is_none());
    }
}
