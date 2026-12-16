// Injected into the test WebView before the shipped diagnostics module binds console.log.
(() => {
    if (window !== window.top) return;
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
        // The nested article can load only if the packaged index, script and catalog worked.
        const frame = document.createElement("iframe");
        frame.sandbox = "allow-scripts allow-same-origin";
        frame.src = "veriq://guide/desktop/index.html?page=settings-diagnostics&lang=zh&theme=dark";
        await new Promise((resolve) => {
            const timeout = setTimeout(resolve, 10000);
            window.addEventListener("guide-probe-ready", () => {
                clearTimeout(timeout);
                resolve();
            }, { once: true });
            document.body.appendChild(frame);
        });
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
