/**
 * 集成测试桥接器用真实宿主接口分阶段下载、验包、离线执行和回传，以便外层在执行阶段关闭控制服务。
 */
import { chromiumForTest } from "./support/chromium.ts";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { DeviceStore } from "../src/enrollment.ts";
import { TrustStore, type IssuerTrust } from "../src/offline/trust.ts";
import { SecretStore } from "../src/credentials/store.ts";
import { downloadBundle } from "../src/offline/download.ts";
import { createDarwinSource } from "../src/execution/darwin-source.ts";
import { verifyBundle } from "../src/offline/verify.ts";
import { runOffline, recoverOffline } from "../src/offline/run.ts";
import { uploadOffline } from "../src/offline/upload.ts";
import { LocalReports } from "../src/offline/reports.ts";
import { LocalStore } from "../src/offline/store.ts";
import type { OfflineResultV1 } from "@veriq/contracts";
process.title = "veriq";
const [phase, profile, release] = process.argv.slice(2);
assert(profile && release);
const input = JSON.parse(await readFile(join(profile, "integration-input.json"), "utf8")) as {
    issuer: IssuerTrust;
    bundleId: string;
    secretVersionId: string;
    secret: string;
    scenario?: string;
};
const config = await new DeviceStore(profile).load();
const trust = new TrustStore(join(profile, "trust"));
const secrets = new SecretStore(join(profile, "secrets"));
const root = join(profile, "offline");
const installed = join(profile, "installed");
const quarantineRecovery = process.platform === "darwin" && input.scenario === "recovery_download";
if (phase === "prepare") {
    await trust.bind(input.issuer, config.server, input.issuer.keys[0]!.fingerprint);
    await secrets.set(
        {
            issuerId: input.issuer.issuerId,
            workspaceId: config.workspaceId,
            secretRef: "business",
            versionId: input.secretVersionId,
        },
        { token: input.secret },
    );
    const archive = join(profile, "bundle.zip");
    await downloadBundle(config, input.bundleId, archive);
    await verifyBundle(archive, {
        trust,
        destination: installed,
        workspaceId: config.workspaceId,
        debug: input.scenario === "draft_suite",
    });
} else if (phase === "execute" || phase === "execute_prefix" || phase === "recover") {
    await assert.rejects(fetch(config.server + "/api/v1/setup", { signal: AbortSignal.timeout(2000) }));
    const darwinSource =
        process.platform === "darwin" ? await createDarwinSource({ temporaryDirectory: profile }) : undefined;
    if (phase === "execute_prefix") {
        const original = LocalStore.prototype.stopped;
        LocalStore.prototype.stopped = function (runId, receipt, owner) {
            const stopped = original.call(this, runId, receipt, owner);
            this.cancel(owner.workspaceId, runId);
            return stopped;
        };
    }
    let result: OfflineResultV1;
    if (phase === "recover") {
        const stop = await recoverOffline(root, darwinSource && { darwinSource });
        const store = await LocalStore.open(root);
        try {
            result = store.result(config.workspaceId, String(store.history(config.workspaceId)[0]!.id));
            if (quarantineRecovery) {
                assert.equal(stop?.reason, "PROCESS_STOP_UNCONFIRMED");
                assert.equal(store.active()?.state, "QUARANTINED");
                assert.equal(store.active()?.attemptId, result.attempts[0]?.attemptId);
            }
        } finally {
            store.close();
        }
    } else
        result = await runOffline(
            { directory: installed },
            {
                root,
                trust,
                secrets,
                releaseDirectory: release,
                browserExecutable: chromiumForTest(),
                deviceId: config.runnerId,
                debug: input.scenario === "draft_suite",
                ...(darwinSource ? { darwinSource } : {}),
                ...(["draft_suite", "matrix"].includes(input.scenario ?? "") ? { browsers: ["firefox" as const] } : {}),
            },
        );
    assert.equal(
        result.outcome,
        phase === "recover" ? "INCOMPLETE" : phase === "execute_prefix" ? "CANCELLED" : "PASSED",
        JSON.stringify(result.attempts.map((a) => ({ outcome: a.outcome, failure: a.failureCode }))),
    );
    const attempt = result.attempts[0]!,
        quarantined = phase === "recover" && quarantineRecovery;
    assert.equal(attempt.processStopped, !quarantined);
    if (["draft_suite", "matrix"].includes(input.scenario ?? "")) {
        assert.equal(result.attempts.length, phase === "execute_prefix" ? 1 : 2);
        for (const attempt of result.attempts) {
            assert.equal(attempt.execution?.roleKey, "auditor");
            assert.equal(attempt.execution?.browser, "chromium");
        }
    }
    const reports = new LocalReports(root, (workspace) => workspace === config.workspaceId);
    const snapshot = await reports.snapshot(config.workspaceId, result.localRunId);
    assert.equal(snapshot.reports[0]!.run.outcome, result.outcome);
    assert.equal(snapshot.reports[0]!.gateNow.passed, false);
    if (quarantined) {
        assert.equal(attempt.processStopScope, undefined);
        assert.equal(attempt.failureCode, "LOCAL_RECOVERY");
        assert.deepEqual(snapshot.artifacts[attempt.attemptId], []);
    } else {
        const trace = attempt.artifacts.find((a) => a.kind === (phase === "recover" ? "DOWNLOAD" : "TRACE"));
        assert(trace?.artifactId);
        const bytes = await reports.readRaw(config.workspaceId, result.localRunId, attempt.attemptId, trace.artifactId);
        assert.equal(createHash("sha256").update(bytes).digest("hex"), trace.sha256);
    }
    await writeFile(join(profile, "local-result.json"), JSON.stringify(result), { mode: 0o600 });
} else if (phase === "upload") {
    const result = JSON.parse(await readFile(join(profile, "local-result.json"), "utf8")) as OfflineResultV1;
    const originalFetch = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = async (...args) => {
        requests++;
        const response = await originalFetch(...args);
        if (!response.ok) {
            const body = (await response.clone().json()) as {
                code?: string;
            };
            process.stderr.write(JSON.stringify({ importHttpStatus: response.status, code: body.code }) + "\n");
        }
        return response;
    };
    if (quarantineRecovery) {
        await assert.rejects(uploadOffline(root, result.localRunId, config), { message: "LOCAL_RUN_UNFINISHED" });
        assert.equal(requests, 0);
    } else {
        const first = await uploadOffline(root, result.localRunId, config);
        const second = await uploadOffline(root, result.localRunId, config);
        assert.equal(first.runId, second.runId);
        assert.equal(second.duplicate, true);
        assert.equal(second.officialGatePassed, false);
        await writeFile(join(profile, "import-receipt.json"), JSON.stringify(first), { mode: 0o600 });
    }
} else throw new Error("INVALID_INTEGRATION_PHASE");
