//! A single-use document for a separate screenshot origin. No exports, scripts,
//! storage permissions, remote resources or application bridge in this window.
use super::Result;
use base64::{Engine, engine::general_purpose::STANDARD};
use std::{io::Cursor, sync::Mutex, time::Duration};
use tauri::{
    Manager, UriSchemeContext, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Wry,
    http::{Request, Response},
    webview::NewWindowResponse,
};
use tokio::sync::oneshot;
use uuid::Uuid;

const INVALID: &str = "IMAGE_INVALID";
const LIMIT: usize = 64 * 1024 * 1024;
struct Document {
    label: String,
    html: Vec<u8>,
    served: oneshot::Sender<()>,
}
static PENDING: Mutex<Option<Document>> = Mutex::new(None);

pub fn serve(ctx: UriSchemeContext<'_, Wry>, req: Request<Vec<u8>>) -> Response<Vec<u8>> {
    if req.method() == "GET"
        && req.uri().host() == Some("preview")
        && req.uri().query().is_none()
        && let Ok(mut pending) = PENDING.lock()
        && let Some(doc) = pending.take_if(|v| {
            v.label == ctx.webview_label()
                && req.uri().path().strip_prefix('/') == Some(v.label.as_str())
        })
    {
        let _ = doc.served.send(());
        return Response::builder()
            .header("Content-Type", "text/html; charset=utf-8")
            .header("Cache-Control", "no-store")
            .header("X-Content-Type-Options", "nosniff")
            .header(
                "Content-Security-Policy",
                "default-src 'none'; img-src data:; style-src 'unsafe-inline'; \
                    base-uri 'none'; frame-ancestors 'none'; sandbox",
            )
            .body(doc.html)
            .unwrap_or_default();
    }
    Response::builder()
        .status(404)
        .body(Vec::new())
        .unwrap_or_default()
}

pub fn decode(bytes: Vec<u8>) -> Result<Vec<u8>> {
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    decoder.set_ignore_iccp_chunk(true);
    decoder.set_ignore_text_chunk(true);
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    decoder.set_limits(png::Limits { bytes: LIMIT });
    let mut reader = decoder.read_info().map_err(|_| INVALID)?;
    let info = reader.info();
    if info.width > 16384
        || info.height > 16384
        || u64::from(info.width) * u64::from(info.height) > 16_777_216
        || info.animation_control.is_some()
    {
        return Err(INVALID);
    }
    let size = reader
        .output_buffer_size()
        .filter(|&v| v <= LIMIT)
        .ok_or(INVALID)?;
    let mut pixels = vec![0; size];
    let frame = reader.next_frame(&mut pixels).map_err(|_| INVALID)?;
    reader.finish().map_err(|_| INVALID)?;
    let mut image = Vec::new();
    let mut encoder = png::Encoder::new(&mut image, frame.width, frame.height);
    encoder.set_color(frame.color_type);
    encoder.set_depth(frame.bit_depth);
    encoder.set_compression(png::Compression::Fast);
    let mut writer = encoder.write_header().map_err(|_| INVALID)?;
    writer
        .write_image_data(&pixels[..frame.buffer_size()])
        .map_err(|_| INVALID)?;
    writer.finish().map_err(|_| INVALID)?;
    if image.len() > 32 * 1024 * 1024 {
        return Err(INVALID);
    }
    let mut html = String::from(
        "<!doctype html><title>VeriQ Screenshot</title><body \
                style=\"margin:0;background:#19212d;display:flex;justify-content:center\"><img alt=\"VeriQ \
                evidence screenshot\" style=\"max-width:100%;object-fit:contain\" src=\"data:image/png;base64,",
    );
    STANDARD.encode_string(image, &mut html);
    html.push_str("\"></body>");
    Ok(html.into_bytes())
}

// Creation is serialized by the evidence dialog permit. Clear on every exit,
// including cancellation while waiting for the WebView to start.
struct Pending;
impl Drop for Pending {
    fn drop(&mut self) {
        if let Ok(mut pending) = PENDING.lock() {
            pending.take();
        }
    }
}
pub async fn create(window: &WebviewWindow, html: Vec<u8>) -> Result<WebviewWindow> {
    let label = format!("screenshot-{}", Uuid::new_v4());
    let url = url::Url::parse(&format!("evidence://preview/{label}")).map_err(|_| INVALID)?;
    let (served, ready) = oneshot::channel();
    let _guard = Pending;
    *PENDING.lock().map_err(|_| INVALID)? = Some(Document {
        label: label.clone(),
        html,
        served,
    });
    // On Linux Tauri caches custom scheme registration by data directory.
    // The ephemeral WebKit context must have its own key to receive this handler.
    #[cfg(target_os = "linux")]
    let context = tempfile::tempdir().map_err(|_| INVALID)?;
    let builder = WebviewWindowBuilder::new(
        window.app_handle(),
        &label,
        WebviewUrl::External(url.clone()),
    );
    #[cfg(target_os = "linux")]
    let builder = builder.data_directory(context.path().to_owned());
    let viewer = builder
        .title("VeriQ · Screenshot")
        .inner_size(1000., 750.)
        .visible(false)
        .incognito(true)
        .devtools(false)
        .disable_drag_drop_handler()
        .on_navigation(move |target| {
            *target == url
                || (cfg!(windows)
                    && matches!(target.scheme(), "http" | "https")
                    && target.host_str() == Some("evidence.preview")
                    && target.path() == url.path()
                    && target.query().is_none())
        })
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_download(|_, _| false)
        .build()
        .map_err(|_| INVALID)?;
    if !matches!(
        tokio::time::timeout(Duration::from_secs(6), ready).await,
        Ok(Ok(()))
    ) {
        let _ = viewer.destroy();
        return Err(INVALID);
    }
    Ok(viewer)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reencode_screenshot_with_pixel_and_size_bounds() {
        let png = |w, h| {
            let mut file = vec![];
            let mut enc = png::Encoder::new(&mut file, w, h);
            enc.add_text_chunk("private".into(), "secret".into())
                .unwrap();
            let mut writer = enc.write_header().unwrap();
            writer.write_image_data(&vec![0; (w * h) as usize]).unwrap();
            writer.finish().unwrap();
            file
        };
        let document = String::from_utf8(decode(png(2, 3)).unwrap()).unwrap();
        let image = STANDARD
            .decode(
                document
                    .split_once("base64,")
                    .unwrap()
                    .1
                    .split('"')
                    .next()
                    .unwrap(),
            )
            .unwrap();
        assert!(!image.windows(6).any(|w| w == b"secret"));
        assert!(decode(png(16385, 1)).is_err());
        assert!(decode(b"<html>not an image</html>".to_vec()).is_err());
    }
}
