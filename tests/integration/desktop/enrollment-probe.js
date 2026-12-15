window.addEventListener("load", async () => {
    if (window.__TAURI_INTERNALS__.metadata.currentWebview.label !== "main") return;
    const lines = [];
    const check = (value, label) => {
        if (!value) throw Error(label);
        lines.push(label);
    };
    const bridge = window.veriq;
    const invoke = (operation, fields = {}) => bridge.local({ operation, ...fields });
    const denied = (operation) =>
        operation.then(
            () => false,
            (e) => String(e) === "ENROLLMENT_DENIED",
        );
    try {
        const initial = await bridge.state();
        const workspaceId = initial.workspace.id;
        if (!initial.agent?.device) {
            check(await denied(invoke("enroll", { name: "  " })), "empty");
            const request = () => invoke("enroll", { name: "smoke" });
            const approve = ({ id, userCode }, ws = workspaceId) =>
                bridge.cloud({
                    operation: "approveEnrollment",
                    params: { enrollmentId: id },
                    data: { workspaceId: ws, userCode, private: true, sharedWithUserIds: [] },
                });
            check(await denied(approve(await request(), crypto.randomUUID())), "scope");
            const wrong = await request();
            check(await denied(approve({ ...wrong, userCode: "WRONG" })), "code");
            check(await denied(approve(wrong)), "consumed");
            const next = await request();
            check(
                Object.keys(next).sort().join(",") === "id,userCode" && /^[0-9A-F]{10}$/.test(next.userCode),
                "challenge",
            );
            check((await approve(next)) == null, "approve");
            check(await denied(approve(next)), "replay");
            const bound = await invoke("pollEnrollment");
            check(bound.workspaceId === workspaceId && (await bridge.state()).agent.device.id === bound.id, "bound");
        } else {
            check(initial.agent.pid === 0, "reloaded");
            check((await invoke("onlineStart")).paused === false, "started");
            check((await bridge.state()).agent.online, "online");
            await invoke("onlineStop");
            await invoke("unbind");
            check(!(await bridge.state()).agent?.device, "retired");
        }
    } catch (e) {
        lines.push("FAILED", String(e).slice(0, 90));
    }
    await window.__TAURI_INTERNALS__.invoke("collect_diagnostics", { lines });
});
