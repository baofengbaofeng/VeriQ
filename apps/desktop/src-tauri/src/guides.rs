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

fn page_id(name: &str) -> bool {
    !name.is_empty() && name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
}

// Match the bundled catalog and preference links emitted by DesktopHelp and index.js.
fn allowed(request: &Request<Vec<u8>>, has_asset: impl Fn(&str) -> bool) -> bool {
    let uri = request.uri();
    if request.method() != "GET" || uri.authority().map(|a| a.as_str()) != Some("guide") {
        return false;
    }
    let path = uri.path();
    let query = uri.query().unwrap_or_default();
    let html = path
        .strip_prefix("/desktop/")
        .and_then(|page| page.strip_suffix(".html"))
        .is_some_and(page_id);
    if !html {
        return query.is_empty()
            && matches!(
                path,
                "/guide.css" | "/guide.js" | "/index.js" | "/desktop/catalog.json"
            )
            && has_asset(&format!("/guides{path}"));
    }
    let mut seen = std::collections::BTreeSet::new();
    for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
        let valid = match key.as_ref() {
            "lang" => matches!(value.as_ref(), "zh" | "en"),
            "theme" => matches!(value.as_ref(), "light" | "dark"),
            "page" if path == "/desktop/index.html" => {
                value != "index"
                    && page_id(&value)
                    && has_asset(&format!("/guides/desktop/{value}.html"))
            }
            _ => false,
        };
        if !valid || !seen.insert(key) {
            return false;
        }
    }
    has_asset(&format!("/guides{path}"))
}

pub fn guide(ctx: UriSchemeContext<'_, Wry>, request: Request<Vec<u8>>) -> Response<Vec<u8>> {
    let path = request.uri().path();
    let key = format!("/guides{path}");
    let resolver = ctx.app_handle().asset_resolver();
    if ctx.webview_label() == "main"
        && allowed(&request, |key| resolver.iter().any(|(path, _)| path == key))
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
    use super::{Request, allowed, guide_policy};

    #[test]
    fn the_guide_origin_accepts_only_packaged_articles_and_presentation_preferences() {
        let accepts = |uri: &str| {
            let request = Request::get(uri).body(Vec::new()).unwrap();
            allowed(&request, |key| {
                matches!(
                    key,
                    "/guides/desktop/index.html"
                        | "/guides/desktop/overview.html"
                        | "/guides/desktop/web-sample.html"
                        | "/guides/desktop/catalog.json"
                        | "/guides/guide.js"
                )
            })
        };
        for url in [
            "veriq://guide/desktop/index.html?page=overview&lang=zh&theme=dark",
            "veriq://guide/desktop/index.html?theme=light&page=web-sample&lang=en",
            "veriq://guide/desktop/index.html?lang=zh",
            "veriq://guide/desktop/overview.html?lang=en&theme=light",
            "veriq://guide/desktop/web-sample.html",
            "veriq://guide/desktop/catalog.json",
            "veriq://guide/guide.js",
        ] {
            assert!(accepts(url), "{url}");
        }
        for url in [
            "veriq://guide/desktop/overview.html?lang=fr",
            "veriq://guide/desktop/overview.html?theme=auto",
            "veriq://guide/desktop/overview.html?lang=en&lang=zh",
            "veriq://guide/desktop/overview.html?lang=en&%6cang=en",
            "veriq://guide/desktop/overview.html?page=overview",
            "veriq://guide/desktop/index.html?page=unknown",
            "veriq://guide/desktop/index.html?page=index",
            "veriq://guide/desktop/index.html?view=full",
            "veriq://guide/desktop/catalog.json?page=overview",
            "veriq://guide/guide.js?theme=light",
            "veriq://guide:7/desktop/overview.html",
            "veriq://example@guide/desktop/overview.html",
            "veriq://guide/desktop/unknown.html",
        ] {
            assert!(!accepts(url), "{url}");
        }
    }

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
