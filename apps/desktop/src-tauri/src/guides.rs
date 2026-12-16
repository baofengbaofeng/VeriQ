//! Serve catalogued static help from its own origin, without filesystem access or a SPA fallback.
use tauri::{
    UriSchemeContext, Wry,
    http::{Request, Response},
};

pub fn guide(ctx: UriSchemeContext<'_, Wry>, request: Request<Vec<u8>>) -> Response<Vec<u8>> {
    let path = request.uri().path();
    let key = format!("/guides{path}");
    let valid = path == "/guide.css"
        || path == "/guide.js"
        || path == "/index.js"
        || path == "/desktop/catalog.json"
        || path
            .strip_prefix("/desktop/")
            .and_then(|page| page.strip_suffix(".html"))
            .is_some_and(|name| {
                !name.is_empty() && name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
            });
    let resolver = ctx.app_handle().asset_resolver();
    if request.method() == "GET"
        && request.uri().host() == Some("guide")
        && ctx.webview_label() == "main"
        && valid
        && resolver.iter().any(|(path, _)| path == key)
        && let Some(asset) = resolver.get(key)
    {
        #[cfg(all(test, feature = "log-probe"))]
        {
            use tauri::Manager;
            println!("GUIDE {path}");
            if path == "/desktop/settings-diagnostics.html"
                && let Some(window) = ctx.app_handle().get_webview_window("main")
            {
                let _ = window.eval("window.dispatchEvent(new Event('guide-probe-ready'))");
            }
        }
        return Response::builder()
            .header("Content-Type",asset.mime_type())
            .header("X-Content-Type-Options","nosniff")
            .header("Content-Security-Policy","default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-src 'self'; img-src 'self'; object-src 'none'; base-uri 'none'")
            .body(asset.bytes().to_vec()).unwrap_or_default();
    }
    Response::builder()
        .status(404)
        .body(Vec::new())
        .unwrap_or_default()
}
