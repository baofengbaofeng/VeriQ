//! Serve catalogued static help from its own origin, without filesystem access or a SPA fallback.
use tauri::{
    UriSchemeContext, Wry,
    http::{Request, Response},
};

fn guide_policy(path: &str) -> &'static str {
    // A sandboxed article has an opaque origin in WKWebView, so 'self' cannot load its two static assets.
    if path.starts_with("/desktop/") && path.ends_with(".html") && path != "/desktop/index.html" {
        "default-src 'none'; script-src 'self' veriq://guide/guide.js; style-src 'self' veriq://guide/guide.css; \
         connect-src 'self'; frame-src 'self'; img-src 'self'; object-src 'none'; base-uri 'none'"
    } else {
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-src 'self'; \
         img-src 'self'; object-src 'none'; base-uri 'none'"
    }
}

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
            .header("Content-Type", asset.mime_type())
            .header("X-Content-Type-Options", "nosniff")
            .header("Content-Security-Policy", guide_policy(path))
            .body(asset.bytes().to_vec())
            .unwrap_or_default();
    }
    Response::builder()
        .status(404)
        .body(Vec::new())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::guide_policy;

    #[test]
    fn sandboxed_articles_only_gain_their_script_and_stylesheet() {
        let index = guide_policy("/desktop/index.html");
        assert!(!index.contains("veriq:"));
        for asset in [
            "/desktop/catalog.json",
            "/guide.js",
            "/guide.css",
            "/index.js",
        ] {
            assert_eq!(guide_policy(asset), index);
        }
        let article = guide_policy("/desktop/settings-diagnostics.html");
        assert!(article.contains("script-src 'self' veriq://guide/guide.js;"));
        assert!(article.contains("style-src 'self' veriq://guide/guide.css;"));
        assert_eq!(
            article
                .replace(" veriq://guide/guide.js", "")
                .replace(" veriq://guide/guide.css", ""),
            index
        );
    }
}
