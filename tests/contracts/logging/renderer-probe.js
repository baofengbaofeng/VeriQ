// Injected into the test WebView before the shipped diagnostics module binds console.log.
(() => {
    const lines = [];
    const log = console.log.bind(console);
    console.log = (line) => {
        if (typeof line === "string" && line.includes("||source=desktop.renderer||")) lines.push(line);
        log(line);
    };
    window.addEventListener("load", async () => {
        const invoke = window.__TAURI_INTERNALS__.invoke;
        await Promise.allSettled([invoke("account"), invoke("account")]);
        lines.length = 0;
        console.debug("suppress");
        console.warn("see /api/private?q=hidden");
        window.dispatchEvent(new Event("unhandledrejection"));
        console.log("key=1||second=2\nline\tend");
        console.info("");
        console.error("password=hidden user@example.test");
        console.log("字🚀|".repeat(500));
        await invoke("collect_diagnostics", { lines });
    });
})();
