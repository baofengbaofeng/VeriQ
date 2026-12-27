// Loaded in the isolated Linux WebKitGTK test only. Exercise the real bundled bridge.
window.addEventListener("load", async () => {
    const invoke = window.__TAURI_INTERNALS__.invoke;
    const lines = [];
    const require = (ok, label) => {
        if (!ok) throw new Error(label);
        lines.push(label);
    };
    const rejects = async (fn, error) => {
        try {
            await fn();
        } catch (reason) {
            require(String(reason) === error, error);
            return;
        }
        throw new Error("unexpected access");
    };
    try {
        const { origin, user, workspace } = await window.veriq.state();
        const scope = { workspaceId: workspace.id, owner: JSON.stringify([origin, user.user.id, workspace.id]) };
        const request = (command) => window.veriq.recordingDraft({ ...scope, ...command });
        const id = "399312df-d82d-4f6a-9695-fc10fb89aeb9";
        const page = () => request({ action: "page", query: { page: 1, size: 1, q: "回归" } });
        if (workspace.role === "VIEWER") {
            await rejects(page, "RECORDING_DENIED");
            await rejects(() => request({ action: "get", id }), "RECORDING_DENIED");
        } else if (workspace.role === "EDITOR" && !workspace.permissions.includes("edit")) {
            const selected = await window.veriq.select(workspace.id);
            require(selected.archived === workspace.archived && (await page()).total === 1,
                workspace.archived ? "archived" : "no edit");
            const draft = await request({ action: "get", id });
            await rejects(() => request({ action: "put", draft: { ...draft, title: "denied" } }), "RECORDING_DENIED");
            await rejects(() => invoke("recording_data", {
                table: false, command: { ...scope, action: "complete", version: 1 }
            }), "RECORDING_DENIED");
            const saved = await invoke("recording_data", { table: false, command: { ...scope, action: "get", id } });
            require(saved.revision === 3 && saved.draft.title === "回归 A", "unchanged");
        } else if (workspace.role === "EDITOR") {
            require((await page()).total === 0, "empty");
            const draft = {
                id,
                title: "",
                roleKey: "",
                kind: "READ",
                environmentVersionId: "",
                catalogVersionId: "",
                datasetVersionId: "",
                dataRowKeys: [],
                datasetBindings: {},
                prepare: [],
                SUCCESS: [],
                FAILURE: [],
                CANCELLED: [],
                annotations: [],
                proposals: [],
                steps: [{ step: { id: "fill_1", action: "fill", target: "button" } }],
            };
            await Promise.all(
                ["回", "回归", "回归 A"].map((title) => request({ action: "put", draft: { ...draft, title } })),
            );
            require((await page()).items[0].label === "回归 A", "ordered");
            const table = (command) => window.veriq.localTable({ workspaceId: scope.workspaceId, ...command });
            const context = await table({
                action: "source",
                source: {
                    type: "workspace",
                    variables: JSON.stringify({ z: "one", a: "two" }),
                    phases: { prepare: [], steps: draft.steps, SUCCESS: [], FAILURE: [], CANCELLED: [] },
                    candidates: [{ locator: { by: "role", role: "button" }, matches: 2 }],
                },
            });
            const choices = (field, page = 1) =>
                table({
                    action: "choices",
                    ...context,
                    selector: { field },
                    query: { page, size: 1 },
                });
            require((await choices("bindings", 2)).items[0].id === "{{vars.a}}", "variable order");
            require((await choices("locators")).items[0].disabled, "ambiguous locator");
            await table({ action: "close", id: context.id });
            await rejects(() => choices("bindings"), "STALE_TABLE_QUERY");
        } else {
            require((await page()).total === 1, "reopened");
            const draft = await request({ action: "get", id });
            require(draft.title === "回归 A" && draft.steps[0].step.action === "fill", "restored");
            await rejects(() => request({ action: "get", id, owner: "forged" }), "RECORDING_DENIED");
            await invoke("recording_data", {
                table: false,
                command: {
                    ...scope,
                    action: "put",
                    expectedRevision: 3,
                    draft: { ...draft, title: "回归 B" },
                },
            });
            await rejects(() => request({ action: "put", draft }), "DRAFT_CONFLICT");
            require((await request({ action: "get", id })).title === "回归 B", "preserved");
        }
    } catch (error) {
        lines.push("FAILED", String(error).slice(0, 80));
    }
    await invoke("collect_diagnostics", { lines });
});
