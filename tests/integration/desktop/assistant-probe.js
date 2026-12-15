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
        const afterLogout = async (label) => {
            check(!(await bridge.state()).user, label);
            await denied(() => bridge.cloud({ operation: "listAccountSessions" }), "SIGNED_OUT");
        };
        if (workspace.name === "password") {
            const rotate = () =>
                bridge.cloud({
                    operation: "changePassword",
                    data: { currentPassword: "probe-current-only", newPassword: "probe-new-only" },
                });
            await denied(rotate, "HOST_HTTP_403 FORBIDDEN");
            check((await bridge.state()).user, "still signed in");
            await rotate();
            await afterLogout("password retired");
            return;
        }
        const params = { workspaceId: workspace.id };
        const resources = await bridge.cloud({
            operation: "listResources",
            params,
            query: { page: 2, size: 2, q: "A & 中" },
        });
        check(resources.total === 3 && resources.items.length === 1, "resource page");
        const target = resources.items[0].id;
        const source = {
            operation: "getPublishedCompiledSource",
            params: { ...params, resourceId: target, versionId: target },
        };
        const directory = await bridge.cloud(source);
        check(directory.files[0].path === "source/目录 A.js", "source directory");
        const sample = await bridge.cloud({ ...source, query: { path: directory.files[0].path } });
        check(sample instanceof Uint8Array && new TextDecoder().decode(sample) === "中文 🧪\r\n", "source bytes");
        await denied(() => bridge.cloud({ ...source, query: { path: "wrong.js" } }), "INVALID_RESPONSE");
        const run = { ...params, runId: target };
        check((await bridge.cloud({ operation: "getCIReport", params: run })).data.gatePassed, "CI report");
        check(
            new TextDecoder().decode(await bridge.cloud({ operation: "getCIJUnit", params: run })) === "<testsuite/>",
            "JUnit",
        );
        const defect = {
            operation: "downloadDefectAttachment",
            params: { ...params, defectId: target, attachmentId: target },
        };
        const wrong = { ...defect, params: { ...defect.params, workspaceId: crypto.randomUUID() } };
        await denied(() => bridge.saveDownload(wrong), "ARTIFACT_DOWNLOAD_DENIED");
        await denied(() => bridge.saveDownload(defect), "ARTIFACT_CHANGED");
        const saved = await bridge.saveDownload({
            operation: "downloadRequirementOriginal",
            params: { ...params, documentId: target },
            query: { attachmentId: target },
        });
        check(saved == null, "saved");
        await denied(() => bridge.saveDownload(defect), "ARTIFACT_PATH_INVALID");
        await denied(() => bridge.saveDownload(defect), "ARTIFACT_DOWNLOAD_DENIED");
        const device = await bridge.cloud({ operation: "getRuntime", params: { ...params, runtimeId: target } });
        check(device.id === target && device.status === "ONLINE" && device.workspaceId === workspace.id, "device");
        const remove = { operation: "removeMember", params: { ...params, userId: target } };
        await denied(() => bridge.cloud(remove), "INVALID_QUERY");
        await denied(() => bridge.cloud({ operation: "unsupported" }), "HOST_OPERATION_UNAVAILABLE");
        check((await bridge.cloud({ ...remove, data: { expectedRevision: 2 } })).removed, "member revision");
        const report = await bridge.streamOpen({
            operation: "streamRunReport",
            params: { ...params, runId: target },
            data: { projection: "header" },
        });
        let events = "";
        for (;;) {
            const part = await bridge.streamPull(report);
            if (part.done) break;
            events += new TextDecoder().decode(part.bytes);
        }
        check(events === "event: status\ndata: CLOSED\n\n", "report stream");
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
        await bridge.cloud({ operation: "revokeAccountSession", params: { sessionId: target } });
        check((await bridge.state()).user, "other session");
        await bridge.cloud({ operation: "revokeAccountSessions", data: {} });
        await waiting;
        await afterLogout("all retired");
        await bridge.streamClose(id);
    } catch (error) {
        lines.push("FAILED", String(error).slice(0, 80));
    } finally {
        await window.__TAURI_INTERNALS__.invoke("collect_diagnostics", { lines });
    }
});
