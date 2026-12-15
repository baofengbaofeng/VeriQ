// Injected into the test WebView before the shipped diagnostics module binds console.log.
(() => {
    const lines = [];
    const log = console.log.bind(console);
    console.log = (line) => {
        if (typeof line === "string" && line.includes("||source=desktop.renderer||")) lines.push(line);
        log(line);
    };
    const capture = console.log;
    window.addEventListener("load", async () => {
        // Tauri installs its bridge first and then imports the app asynchronously.
        // The load event can precede installation of the diagnostics wrappers.
        const deadline = performance.now() + 5000;
        while (console.log === capture && performance.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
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
