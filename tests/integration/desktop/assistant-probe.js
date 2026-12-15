// Injected into the test-only Linux WebKitGTK build. No access to the host token.
window.addEventListener("load", async () => {
    const lines = [];
    const check = (value, label) => {
        if (!value) throw new Error(label);
        lines.push(label);
    };
    const denied = async (fn, label) => {
        const value = await fn().then(() => "", String);
        check(value === label, label);
    };
    try {
        const bridge = window.veriq;
        const { workspace } = await bridge.state();
        const params = { workspaceId: workspace.id };
        const settings = { operation: "getAgentSettings", params };
        await denied(
            () => bridge.cloud({ ...settings, params: { workspaceId: crypto.randomUUID() } }),
            "WORKSPACE_DENIED",
        );
        check((await bridge.cloud(settings)).enabled, "settings");
        const created = await bridge.cloud({ operation: "createAgentSession", params, data: { title: "私密标题" } });
        const sessions = await bridge.cloud({
            operation: "listAgentSessions",
            params,
            query: { page: 1, size: 8, q: "私密 & 标题" },
        });
        check(sessions.items[0].id === created.id, "directory");
        const command = {
            operation: "streamAgentTurn",
            params: { ...params, sessionId: created.id },
            data: { requestId: crypto.randomUUID(), text: "私密问题", domain: "AUTO", delegationMode: "AUTO" },
        };
        const id = await bridge.streamOpen(command);
        await denied(() => bridge.streamOpen(command, id), "STREAM_BUSY");
        const decoder = new TextDecoder();
        let text = "";
        for (;;) {
            const part = await bridge.streamPull(id);
            if (part.done) break;
            text += decoder.decode(part.bytes, { stream: true });
        }
        check(text + decoder.decode() === "event: delta\ndata: 私密回复\n\n", "utf8");
        await denied(() => bridge.streamPull(id), "STREAM_TRANSPORT_UNAVAILABLE");
        check((await bridge.streamOpen(command, id)) === id, "reuse");
        const waiting = denied(() => bridge.streamPull(id), "STREAM_TRANSPORT_UNAVAILABLE");
        await bridge.streamClose(id);
        await waiting;
        await bridge.streamClose(id);
    } catch (error) {
        lines.push("FAILED", String(error).slice(0, 80));
    }
    await window.__TAURI_INTERNALS__.invoke("collect_diagnostics", { lines });
});
