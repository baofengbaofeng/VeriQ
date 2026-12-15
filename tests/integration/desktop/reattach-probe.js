window.addEventListener("load", async () => {
    if (window.__TAURI_INTERNALS__.metadata.currentWebview.label !== "main") return;
    let lines;
    try {
        const bridge = window.veriq;
        const { user, workspace, agent } = await bridge.state();
        const snapshot = await bridge.concurrency(
            { user: user.user.id, workspace: workspace.id, device: agent.device.id },
            { op: "status" },
        );
        const running = snapshot.slots.filter((s) => s.state === "running");
        if (running.length !== 1 || !snapshot.readOnly) throw Error();
        const [{ attempt, generation, slot }] = running;
        lines = [String(agent.pid), attempt, String(generation), String(slot)];
    } catch {
        lines = ["FAILED"];
    }
    await window.__TAURI_INTERNALS__.invoke("collect_diagnostics", { lines });
});
