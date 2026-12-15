// Two fresh hosts share one private profile. Only the old service receives the original token.
window.addEventListener("load", async () => {
    const lines = [];
    try {
        const bridge = window.veriq;
        const initial = await bridge.state();
        const next = initial.workspace?.name ?? initial.origin;
        if (initial.user) {
            for (const [origin, proxy, code] of [
                [`${next}/api`, "", "INVALID_ORIGIN"],
                [next, "http://user@relay:9000", "PROXY_INVALID"],
            ]) {
                const error = await bridge.configure(origin, proxy).then(() => "", String);
                if (error !== code) throw Error("wrong rejection");
                lines.push(code);
            }
            if (!(await bridge.state()).user) throw Error("early logout");
            await bridge.configure(next, "http://relay.example:9000");
        }
        const state = await bridge.state();
        if (state.user || state.workspace || state.origin !== next || state.proxy !== "http://relay.example:9000")
            throw Error("unexpected connection");
        lines.push(state.origin, "signed out");
    } catch (error) {
        lines.push("FAILED", String(error).slice(0, 80));
    }
    await window.__TAURI_INTERNALS__.invoke("collect_diagnostics", { lines });
});
