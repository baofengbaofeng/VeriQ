import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { certificate } from "../assets/loopback-cert.mjs";

export async function liveSource({ call, update, base, ws, token, entry, accountId, catalogVersionId }) {
    const temp = await mkdtemp(join(tmpdir(), "veriq-live-"));
    let child, source;
    const close = async () => {
        if (child && child.exitCode === null) {
            const exited = once(child, "exit");
            child.kill();
            await exited;
        }
        source?.close();
        source?.closeAllConnections();
        await rm(temp, { recursive: true, force: true });
    };
    try {
        const file = certificate(temp);
        const alias = randomUUID();
        const privateValue = randomUUID();
        let count = 0;
        const bytes = Buffer.from(
            JSON.stringify({
                items: [
                    { id: "one", label: "Open" },
                    { id: "two", label: privateValue },
                ],
            }),
        );
        const size = Buffer.alloc(8);
        size.writeBigUInt64BE(BigInt(bytes.length));
        const digest = createHash("sha256").update(size).update(bytes).digest("hex");
        source = createServer({ key: file("site.key"), cert: file("site.pem") }, (req, res) => {
            if (req.url !== "/expected" || req.method !== "GET") return res.writeHead(400).end();
            count++;
            res.writeHead(200, { "content-type": "application/json" }).end(bytes);
        }).listen(0, "127.0.0.1");
        await once(source, "listening");
        const api = "http://127.0.0.1:" + Number(process.env.TEST_DYNAMIC_API_PORT ?? 13563);
        const connection = {
            workspaceId: ws,
            userIds: [accountId],
            environmentVersionId: entry.environmentVersionId,
            origin: "https://127.0.0.1:" + source.address().port,
            address: "127.0.0.1",
            caPem: file("ca.pem"),
            routes: { "/expected": ["GET"] },
            authKinds: ["NONE"],
        };
        const env = {
            ...process.env,
            VERIQ_ORIGIN: api,
            VERIQ_HTTP_DATASETS: JSON.stringify({ [alias]: connection }),
        };
        delete env.VERIQ_ADMIN_PASSWORD;
        child = spawn(
            resolve(env.CARGO_TARGET_DIR ?? "target", "debug/veriq-server"),
            ["--listen", new URL(api).host],
            { env, stdio: ["ignore", "pipe", "pipe"] },
        );
        // This API runs separately from the main pair. Record only the
        // normalized routes and status codes, never a lease or request body.
        for (const channel of [child.stdout, child.stderr]) {
            createInterface({ input: channel }).on("line", (line) => {
                const match = line.match(/event=request.finished\|\|uri=([^|]+)\|\|errno=(\d+)/);
                if (!match) return;
                const [, route, status] = match;
                if (/^\/api\/v1\/runtime\/attempts\/\{id\}\/(?:step-files|datasets|credentials)$/.test(route))
                    console.log("POST", route, status);
            });
        }
        for (let i = 0; i < 100; i++) {
            assert.equal(child.exitCode, null);
            if (
                await fetch(api + "/ready").then(
                    (r) => r.ok,
                    () => false,
                )
            )
                break;
            await sleep(100);
        }
        const publish = async (kind, document) => {
            const key = "LIVE_" + randomUUID().toUpperCase();
            if (kind === "CASE") document.caseKey = key;
            const resource = await call(
                api,
                base + "/resources",
                token,
                { kind, key, name: key, content: { kind, document } },
                201,
            );
            const path = base + "/resources/" + resource.id;
            const { revision, sourceHash } = await call(api, path + "/validation-preview", token);
            const job = await call(api, path + "/validate", token, { revision, sourceHash }, 202);
            const status = base + "/jobs/" + job.id;
            for (let i = 0; i < 450; i++) {
                const current = await call(api, status, token);
                if (current.state === "FINISHED") {
                    assert.equal(current.outcome, "PASSED", JSON.stringify(current.diagnostics));
                    const receipt = await call(api, status + "/validation-receipt", token);
                    return call(api, path + "/publish", token, { revision, validationReceiptId: receipt.id }, 201);
                }
                await sleep(200);
            }
            throw Error("live dataset compilation timeout");
        };
        const dataset = await publish("DATASET", {
            schemaVersion: "2.0",
            shape: "TABLE",
            fields: { label: { type: "string", required: true, nullable: false } },
            source: {
                kind: "HTTP",
                connectionRef: alias,
                environmentVersionId: entry.environmentVersionId,
                method: "GET",
                path: "/expected",
                query: [],
                headers: {},
                parameters: {},
                body: null,
                auth: { kind: "NONE" },
                mapping: { rows: "/items", key: "/id", values: { label: "/label" } },
            },
        });
        const assertion = {
            type: "ui",
            target: "name",
            operator: "textEquals",
            severity: "BLOCK",
            expectedSource: "catalog",
            datasetExpected: { op: "field", alias: "lookup", key: "one", field: "label" },
        };
        const bytesToUpload = Buffer.from("verified upload\n");
        const uploadId = randomUUID();
        await update(
            api,
            base + "/attachment-uploads/" + uploadId,
            "PUT",
            {
                purpose: "STEP_FILE",
                offset: 0,
                sizeBytes: bytesToUpload.length,
                dataBase64: bytesToUpload.toString("base64"),
            },
            200,
            token,
        );
        const fileVersion = await call(api, base + "/step-files", token, {
            name: "probe.txt",
            mediaType: "text/plain",
            uploadId,
            sha256: createHash("sha256").update(bytesToUpload).digest("hex"),
        });
        assert.equal(fileVersion.sha256, createHash("sha256").update(bytesToUpload).digest("hex"));
        const slot = "step-files/" + fileVersion.versionId;
        const plan = await publish("CASE", {
            schemaVersion: "1.0",
            title: "Live expected value",
            kind: "READ",
            roleKey: "reader",
            catalogVersionId,
            datasetBindings: { lookup: dataset.id },
            steps: [
                {
                    id: "open",
                    action: "goto",
                    path: "/",
                    afterAssertions: [
                        { id: "one", ...assertion },
                        { id: "two", ...assertion },
                    ],
                },
                {
                    id: "attach",
                    action: "upload",
                    target: "file",
                    value: [slot],
                    afterAssertions: [
                        {
                            id: "attached",
                            type: "ui",
                            target: "name",
                            operator: "textEquals",
                            expected: "Received",
                            severity: "BLOCK",
                            expectedSource: "test page",
                        },
                    ],
                },
            ],
        });
        assert.equal(count, 0);
        return {
            api,
            privateValue,
            close,
            async verify(poll) {
                const run = await call(api, base + "/runs", token, {
                    publicationId: plan.id,
                    requestId: randomUUID(),
                    matrix: [entry],
                });
                const versions = await call(api, base + "/runs/" + run.runId + "/step-files", token);
                assert.deepEqual(versions.files, { [slot]: fileVersion });
                assert.equal(JSON.stringify(versions).includes("dataBase64"), false);
                const row = await poll(async () => {
                    const {
                        items: [item],
                    } = await call(api, base + "/runs/" + run.runId, token);
                    return item.phase === "CLOSED" && item;
                });
                const report = await call(api, "reports/" + row.attemptId, token);
                assert.ok(!JSON.stringify(report).includes(privateValue));
                assert.equal(
                    row.outcome,
                    "PASSED",
                    JSON.stringify({ count, reads: report.datasetReads, events: report.events.map((e) => e.type) }),
                );
                assert.equal(count, 1);
                assert.equal(report.datasetReads.length, 1);
                const [receipt] = report.datasetReads;
                assert.equal(receipt.responseSha256, digest);
                assert.equal(receipt.rowCount, 2);
                assert.equal(receipt.policy, "LIVE_PER_PHASE");
                assert.equal(receipt.replayable, false);
                assert.equal(receipt.sourceVersionId, dataset.id);
                assert.deepEqual(report.events.find((e) => e.type === "CASE_RESULT").result.steps[0].assertions, [
                    "PASSED",
                    "PASSED",
                ]);
                const uploadResult = report.events.find((e) => e.type === "CASE_RESULT").result.steps[1];
                assert.deepEqual(uploadResult.assertions, ["PASSED"]);
                const history = await call(api, base + "/attempts/" + row.attemptId + "/history?after=0", token);
                const event = history.items.find((e) => e.payload.sample);
                assert.equal(event.payload.sample.responseSha256, digest);
                assert.equal(event.payload.sample.replayable, false);
                assert.ok(!JSON.stringify(history).includes(privateValue));
                if (process.env.VERIQ_TEST_WORKSPACE_UI === "1")
                    await (
                        await import("../../e2e/browser/journeys/rust-live-dataset.mjs")
                    ).checkLiveDataset(api, ws, run.runId, row, digest, privateValue);
                console.log(
                    "PASS managed Chromium live HTTP assertions share one phase, bounded pooled read," +
                        " hash and non-replayable redacted timeline",
                );
            },
        };
    } catch (error) {
        await close();
        throw error;
    }
}
