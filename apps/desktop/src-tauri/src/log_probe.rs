//! Only linked in the test executable. The shipped host has no log export IPC command.
use tauri::{AppHandle, plugin::Builder};

#[tauri::command]
pub(super) fn collect_diagnostics(app: AppHandle, lines: Vec<String>) {
    println!("RENDERER {}", serde_json::to_string(&lines).unwrap());
    if std::env::var("VERIQ_REATTACH_PROBE").as_deref() != Ok("kill") {
        app.exit(0);
    }
}

#[tauri::command]
pub(super) fn evidence_window_count(app: AppHandle) -> usize {
    use tauri::Manager;
    app.webview_windows()
        .keys()
        .filter(|label| label.starts_with("screenshot-") || label.starts_with("trace-"))
        .count()
}

#[test]
#[ignore = "requires a compiled renderer, test token, isolated loopback API and virtual display"]
fn native_console() {
    assert_eq!(std::env::var("VERIQ_LOG_PROBE").unwrap(), "1");
    assert!(
        std::env::var("VERIQ_ORIGIN")
            .unwrap()
            .starts_with("http://127.0.0.1:")
    );
    veriq_telemetry::init();
    let init = if std::env::var_os("VERIQ_DEVICE_PROBE").is_some() {
        include_str!("../../../../tests/integration/desktop/enrollment-probe.js")
    } else if std::env::var_os("VERIQ_REATTACH_PROBE").is_some() {
        include_str!("../../../../tests/integration/desktop/reattach-probe.js")
    } else if std::env::var("VERIQ_REPORT_HOST_TEST").is_ok() {
        include_str!("../../../../tests/integration/desktop/reports-probe.js")
    } else if std::env::var("VERIQ_CONNECTION_PROBE").as_deref() == Ok("1") {
        include_str!("../../../../tests/integration/desktop/connection-probe.js")
    } else if std::env::var("VERIQ_ASSISTANT_PROBE").as_deref() == Ok("1") {
        include_str!("../../../../tests/integration/desktop/assistant-probe.js")
    } else if std::env::var("VERIQ_DRAFT_PROBE").as_deref() == Ok("1") {
        include_str!("../../../../tests/integration/desktop/draft-probe.js")
    } else {
        include_str!("../../../../tests/contracts/logging/renderer-probe.js")
    };
    let app = super::desktop()
        .any_thread()
        .plugin(
            Builder::<tauri::Wry>::new("logprobe")
                .js_init_script(init)
                .build(),
        )
        .build(tauri::generate_context!())
        .unwrap();
    assert_eq!(app.run_return(|_, _| {}), 0);
}
