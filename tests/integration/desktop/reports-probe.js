window.addEventListener("load", async () => {
    if (window.__TAURI_INTERNALS__.metadata.currentWebview.label !== "main") return;
    const lines = [];
    const check = (condition, label) => {
        if (!condition) throw Error(label);
        lines.push(label);
    };
    try {
        const bridge = window.veriq;
        const state = await bridge.state();
        const workspaceId = state.workspace.id;
        const health = await bridge.local({ operation: "doctor" });
        check(
            health.profilePrivate &&
                health.session === "AUTHENTICATED" &&
                health.desktop.host === "Tauri" &&
                health.agent.pid > 0 &&
                health.agent.nodeCompatible &&
                health.agent.headlessBinary &&
                health.agent.supervisorPresent &&
                !JSON.stringify(health).includes(workspaceId),
            "doctor",
        );
        const status = await bridge.local({ operation: "status" });
        check(
            status.historyCount === 1 &&
                status.browser.available &&
                status.browser.version === "r1254" &&
                status.node.startsWith("24."),
            "inventory",
        );
        const device = await bridge.local({ operation: "device" });
        check(
            device.id === status.device.id &&
                device.status === "ONLINE" &&
                device.workspaceId === workspaceId,
            "device",
        );
        const load = (operation, params = {}) => bridge.local({ operation, workspaceId, ...params });
        const history = await load("historyPage", {
            query: { size: 1, sort: "createdAt:desc", state: "FINISHED" },
        });
        const runId = history.items[0].id;
        check(history.total === 1, "history");
        const header = await load("reportHeader", { runId });
        check(
            header.run.source === "OFFLINE_IMPORT" &&
                header.run.outcome === "PASSED" &&
                !header.gateNow.passed,
            "offline gate",
        );
        const result = await load("casesPage", { runId, query: { status: "PASSED" } });
        const row = result.items[0];
        check(
            row.title === "native" && row.provenance.publicationId === row.caseVersionId,
            "published version",
        );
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
        check(
            (await bridge.lifecycle("stop").then(() => "unexpected", String)) === "AGENT_SCOPE_DENIED",
            "viewer cannot stop",
        );
        check(
            (await bridge.local({ operation: "onlineStart" }).then(() => "unexpected", String)) ===
                "AGENT_SCOPE_DENIED",
            "viewer cannot start",
        );
        const retention = {
            metadataDays: 90,
            bundleDays: 14,
            rawSuccessDays: 7,
            rawFailureDays: 30,
            batchSize: 1,
        };
        check(
            (await load("pruneCache", retention).then(() => "unexpected", String)) === "AGENT_SCOPE_DENIED",
            "viewer cannot prune",
        );
        const artifactId = artifacts.items.find((v) => v.kind === "TRACE").id;
        const preview = (local, id) =>
            bridge.artifact({ local, runId, attemptId, artifactId: id, action: "preview" });
        check(
            (await preview(true, artifactId).then(() => "unexpected", String)) === "SCREENSHOT_REQUIRED",
            "preview mismatch",
        );
        await preview(false, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
        check((await window.__TAURI_INTERNALS__.invoke("evidence_window_count")) === 1, "isolated preview");
        await bridge.artifact({
            local: true,
            runId,
            attemptId,
            artifactId,
            action: "trace",
            preferences: { language: "zh", theme: "dark" },
        });
        check((await window.__TAURI_INTERNALS__.invoke("evidence_window_count")) === 2, "isolated trace");
        const save = (local) =>
            bridge.artifact({
                local,
                runId,
                attemptId,
                artifactId: local ? artifactId : crypto.randomUUID(),
                action: "save",
            });
        check((await save(true)) == null, "local save");
        check((await save(false)) == null, "cloud save");
        check((await save(false).then(() => "unexpected", String)) === "ARTIFACT_CHANGED", "tampered");
        check((await save(false).then(() => "unexpected", String)) === "ARTIFACT_DOWNLOAD_DENIED", "revoked");
        check(
            (await save(true).then(() => "unexpected", String)) === "ARTIFACT_DOWNLOAD_DENIED",
            "no permission",
        );
        for (const [operation, params] of [
            ["historyPage", { workspaceId: crypto.randomUUID() }],
            ["reportEvents", { runId, attemptId: crypto.randomUUID(), afterSequence: 0 }],
            ["historyPage", { query: { size: 101 } }],
        ]) {
            const code = await load(operation, params).then(() => "unexpected", String);
            check(["AGENT_REJECTED", "AGENT_SCOPE_DENIED"].includes(code), "denied");
        }
        check(
            (await load("pruneCache", { ...retention, batchSize: 101 }).then(() => "unexpected", String)) ===
                "LOCAL_RETENTION_INPUT_INVALID",
            "prune budget",
        );
        check(
            (await load("pruneCache", { ...retention, workspaceId: crypto.randomUUID() }).then(
                () => "unexpected",
                String,
            )) === "LOCAL_RETENTION_WORKSPACE_MISMATCH",
            "prune scope",
        );
        const outcome = await load("pruneCache", retention);
        check(
            outcome.examinedRuns === 0 && outcome.hasMore === false && outcome.rawRetiredRuns === 0,
            "offline cache protected",
        );
        await bridge.lifecycle("stop");
        const stopped = (await bridge.state()).agent;
        check(stopped.pid === 0 && !stopped.online, "stopped");
        const started = await bridge.local({ operation: "onlineStart" });
        const replacement = (await bridge.state()).agent;
        check(
            replacement.online &&
                replacement.pid > 0 &&
                replacement.pid !== status.pid &&
                replacement.device.id === device.id &&
                started.paused === false &&
                started.settings.revision === 5 &&
                replacement.historyCount === 1,
            "restarted paused then resumed",
        );
        await bridge.local({ operation: "onlineStop" });
        await bridge.local({ operation: "onlineStart" });
        check((await bridge.state()).agent.pid === replacement.pid, "resume without respawn");
        const rechecked = await bridge.local({ operation: "recover" });
        check(rechecked.inventory.pid === replacement.pid && !rechecked.paused, "recovery without restart");
        const fingerprint = "21fe31dfa154a261626bf854046fd2271b7bed4b6abe45aa58877ef47f9721b9";
        const trust = (revision, revoked = false) =>
            bridge.local({
                operation: "trust",
                issuer: {
                    issuerId: "qa",
                    revision,
                    keys: [
                        {
                            keyId: "fixture",
                            algorithm: "Ed25519",
                            publicKey: "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=",
                            fingerprint,
                            revoked,
                        },
                    ],
                },
                fingerprint,
            });
        check((await trust(1).then(() => "unexpected", String)) === "AGENT_BUSY", "issuer locked");
        await bridge.lifecycle("stop");
        check((await bridge.state()).agent.pid === 0, "second stop");
        check((await trust(1)) == null, "issuer confirmed");
        check((await trust(1).then(() => "unexpected", String)) === "ISSUER_NOT_TRUSTED", "issuer replay");
        check((await trust(2, true)) == null, "issuer revoked");
        check((await trust(3).then(() => "unexpected", String)) === "ISSUER_NOT_TRUSTED", "issuer rollback");
        await bridge.logout();
        for (
            let i = 0;
            i < 100 && (await window.__TAURI_INTERNALS__.invoke("evidence_window_count")) > 0;
            i++
        ) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        check((await window.__TAURI_INTERNALS__.invoke("evidence_window_count")) === 0, "preview closed");
    } catch (e) {
        lines.push("FAILED", String(e).slice(0, 80));
    }
    await window.__TAURI_INTERNALS__.invoke("collect_diagnostics", { lines });
});
