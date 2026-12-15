window.addEventListener("load", async () => {
    const lines = [];
    const check = (condition, label) => {
        if (!condition) throw Error(label);
        lines.push(label);
    };
    try {
        const bridge = window.veriq;
        const state = await bridge.state();
        const workspaceId = state.workspace.id;
        const load = (operation, params = {}) => bridge.local({ operation, workspaceId, ...params });
        const history = await load("historyPage", { query: { size: 1, sort: "createdAt:desc", state: "FINISHED" } });
        const runId = history.items[0].id;
        check(history.total === 1, "history");
        const header = await load("reportHeader", { runId });
        check(
            header.run.source === "OFFLINE_IMPORT" && header.run.outcome === "PASSED" && !header.gateNow.passed,
            "offline gate",
        );
        const result = await load("casesPage", { runId, query: { status: "PASSED" } });
        const row = result.items[0];
        check(row.title === "native" && row.provenance.publicationId === row.caseVersionId, "published version");
        const attemptId = row.attempts[0].id;
        const events = await load("reportEvents", { runId, attemptId, afterSequence: 0 });
        check(
            events.items.length > 0 && events.items.every((v) => v.payload.withheld && !v.valuesAvailable),
            "timeline",
        );
        const artifacts = await load("artifactPage", { runId, attemptId, query: { sort: "sizeBytes:desc" } });
        check(
            artifacts.items.some((v) => v.kind === "TRACE" && v.state === "AVAILABLE"),
            "artifacts",
        );
        for (const [operation, params] of [
            ["historyPage", { workspaceId: crypto.randomUUID() }],
            ["reportEvents", { runId, attemptId: crypto.randomUUID(), afterSequence: 0 }],
            ["historyPage", { query: { size: 101 } }],
        ]) {
            const code = await load(operation, params).then(() => "unexpected", String);
            check(["AGENT_REJECTED", "AGENT_SCOPE_DENIED"].includes(code), "denied");
        }
    } catch (e) {
        lines.push("FAILED", String(e).slice(0, 80));
    }
    await window.__TAURI_INTERNALS__.invoke("collect_diagnostics", { lines });
});
