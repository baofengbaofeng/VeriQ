/**
 * Portable regression verifies only trusted capability rejection and the contract of the existing kernel backend;
 * it does not modify process.platform, does not simulate Mac file semantics, and does not count this group's
 * passes as real Mac business. Both a missing new interface and bad data must remain fail-closed before business
 * download or controlled derivation.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, realpath, mkdir, writeFile, copyFile, unlink, symlink } from "node:fs/promises";
import { writeFileSync, renameSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExecutionSupervisor, type SupervisorOptions } from "../src/execution/supervisor.ts";
import { ProcessSupervisor } from "../src/execution/processes.ts";
import { runOffline, type OfflineConfig } from "../src/offline/run.ts";
import { requireDarwinSource, type DarwinSourceCapability } from "../src/execution/darwin-source.ts";
import { updatePrivate, readPrivate } from "../src/host/private-files.ts";
import { leaseDeadline } from "../src/agent/lease.ts";
import { businessLeaseWindow } from "./fixtures/business-engine.ts";

/**
 * A real native failure error may contain private endpoints, stacks, and nested causes; diagnostics deliver only a
 * fixed error classification and numeric startup facts, copying no dynamic string.
 */
test("native business failure diagnostics expose only safe classes and launch facts", async () => {
    const helper = await import("./fixtures/business-engine.ts");
    const classify = Reflect.get(helper, "nativeBusinessFailure");
    assert.equal(typeof classify, "function");
    const marker = "ws://127.0.0.1:12345/private-native-diagnostic-marker";
    const timeout = new Error(marker, { cause: new Error(marker) });
    timeout.name = "TimeoutError";
    const custom = new Error(marker);
    custom.name = marker;
    for (const [error, errorClass, timeoutError] of [
        [new Error(marker), "Error", false],
        [new TypeError(marker), "TypeError", false],
        [timeout, "TimeoutError", true],
        [custom, "OTHER_ERROR", false],
        [{ name: "TimeoutError", message: marker, stack: marker }, "NON_ERROR", false],
    ] as const) {
        const result = classify("BROWSER_LAUNCH", error, { elapsedMs: 1234.6, publicServerReturned: false });
        assert.deepEqual(result, {
            nativeFailure: {
                phase: "BROWSER_LAUNCH",
                error: true,
                code: "OTHER",
                moduleMissing: false,
                connectionError: false,
                errorClass,
                timeoutError,
                elapsedMs: 1235,
                publicServerReturned: false,
            },
        });
        assert.equal(JSON.stringify(result).includes(marker), false);
    }
    const changing = new Error(marker);
    let nameReads = 0;
    Object.defineProperty(changing, "name", { get: () => (++nameReads === 1 ? "Error" : marker) });
    const stable = classify("BROWSER_LAUNCH", changing);
    assert.equal(nameReads, 1);
    assert.equal(stable.nativeFailure.errorClass, "Error");
    assert.equal(JSON.stringify(stable).includes(marker), false);
    assert.equal(classify("OFFLINE_RUN", new Error("COMMIT_UNCONFIRMED")).nativeFailure.code, "COMMIT_UNCONFIRMED");
});

/**
 * The third probe, which loses the activation receipt, must offer exactly a sixty-second lease window; fixed real
 * time samples plus one advanced by one millisecond are injected into the production deadline calculation, avoiding
 * an independent wall-clock sample that makes a valid probe fail early and hides the subsequent lost-activation
 * assertion.
 */
for (const step of [1, 0]) {
    test(`business lease window accepts a ${step === 1 ? "one-millisecond advancing" : "fixed"} clock`, () => {
        const timestamp = Date.parse("2026-11-15T12:00:00.000Z");
        let reads = 0;
        const window = businessLeaseWindow(() => timestamp + step * reads++);
        const deadline = leaseDeadline(
            {
                serverTime: window.serverTime,
                leaseExpiresAt: window.expiresAt,
                leaseDurationMs: 60000,
            },
            100,
            110,
        );
        assert.equal(deadline, 59100);
        assert.equal(Date.parse(window.expiresAt) - Date.parse(window.serverTime), 60000);
    });
}

test("serialized or asserted source objects cannot enable online or offline business", async () => {
    for (const value of [
        {},
        Object.freeze({ supported: true, platform: "darwin" }),
        JSON.parse('{"darwinSource":true}'),
    ]) {
        const capability = value as DarwinSourceCapability;
        assert.throws(() => requireDarwinSource(capability), /DARWIN_SOURCE_CAPABILITY_REQUIRED/);
        assert.throws(
            () => new ExecutionSupervisor({ darwinSource: capability } as SupervisorOptions),
            /DARWIN_SOURCE_CAPABILITY_REQUIRED/,
        );
        await assert.rejects(
            runOffline({ directory: "must-not-be-read" }, {
                darwinSource: capability,
            } as OfflineConfig),
            /DARWIN_SOURCE_CAPABILITY_REQUIRED/,
        );
    }
});

test("private JSON updates retain the one MiB caller cap and previous committed state", async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "veriq-config-cap-"));
    try {
        await updatePrivate(root, "config.json", () => ({ value: "retained" }));
        await assert.rejects(
            updatePrivate(root, "config.json", () => ({ value: "x".repeat(1024 * 1024) })),
            /CONFIGURATION_LIMIT/,
        );
        assert.deepEqual(await readPrivate(root, "config.json"), { value: "retained" });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test(
    "the optional Darwin deadline leaves the actual Linux kernel drain unchanged",
    { skip: process.platform !== "linux" },
    async () => {
        const root = await mkdtemp(join(tmpdir(), "veriq-legacy-deadline-"));
        const processes = new ProcessSupervisor(root);
        try {
            const child = await processes.start("legacy-deadline", {
                executable: process.execPath,
                args: ["-e", 'console.log("ready");setInterval(()=>{},1000)'],
                cwd: root,
            });
            await child.firstLine();
            const stop = await processes.terminateAttempt("legacy-deadline", "TEST_STOP", Number.NaN);
            assert.equal(stop.processStopped, true);
            assert.equal(stop.processStopScope, "FULL_DESCENDANT_TREE");
            await child.exited;
        } finally {
            await processes.terminateAttempt("legacy-deadline", "TEST_FINALLY");
            await rm(root, { recursive: true, force: true });
        }
    },
);

/**
 * The diagnostic waiter uses a real HTTP listener object and AbortSignal to verify that early completion,
 * rejection, and cancellation all return control flow, and finally must close this run's resources and remove
 * listeners; these Promises represent only fixture scheduling results and do not fabricate SDK case results,
 * native stop proofs, or browser exit facts.
 */
for (const scenario of ["fulfilled", "rejected", "cancelled", "ready"] as const)
    test(`business diagnostic watch releases owned resource after ${scenario}`, async () => {
        const { createServer } = await import("node:http");
        const { default: EventEmitter } = await import("node:events");
        const helper = await import("./fixtures/business-engine.ts");
        const server = createServer((_request, response) => response.end());
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const controller = new AbortController(),
            before = EventEmitter.getEventListeners(controller.signal, "abort").length;
        let finish!: (value: number) => void, reject!: (error: Error) => void;
        const running = new Promise<number>((resolve, fail) => {
            finish = resolve;
            reject = fail;
        });
        let watch:
            | {
                  waitFor(ready: Promise<unknown>, phase: "BARRIER" | "STOP"): Promise<void>;
                  result(): Promise<number>;
                  close(): void;
              }
            | undefined;
        try {
            const factory = Reflect.get(helper, "watchBusinessRun");
            assert.equal(
                typeof factory,
                "function",
                "Business diagnostics need an immediate run completion/rejection observer",
            );
            watch = factory(running, controller.signal);
            const readiness = scenario === "ready" ? Promise.resolve() : new Promise<void>(() => {});
            const observed = watch!.waitFor(readiness, "BARRIER");
            if (scenario === "fulfilled") {
                finish(7);
                await assert.rejects(observed, /BUSINESS_RUN_COMPLETED_BEFORE_BARRIER/);
            }
            if (scenario === "rejected") {
                reject(new Error("private-unprinted-source"));
                await assert.rejects(observed, /BUSINESS_RUN_REJECTED_BEFORE_BARRIER/);
            }
            if (scenario === "cancelled") {
                controller.abort(new Error("private-unprinted-cancellation"));
                await assert.rejects(observed, /BUSINESS_TEST_CANCELLED/);
            }
            if (scenario === "ready") {
                await observed;
                finish(7);
                assert.equal(await watch!.result(), 7);
            }
        } finally {
            finish(7);
            watch?.close();
            await new Promise<void>((resolve, fail) => server.close((error) => (error ? fail(error) : resolve())));
        }
        assert.equal(server.listening, false);
        assert.equal(EventEmitter.getEventListeners(controller.signal, "abort").length, before);
    });

/**
 * The primary report role comes from the actual collector's fixed path and delivery alias; viewer and referenced
 * HTML still retain raw byte scanning but must not be required to own the ZIP embedded in the primary report. This
 * contract prevents an ordinary viewer asset from turning the exit-fact observer into an asynchronous rejection
 * that pollutes the next fixture's recovery order.
 */
test("business report roles distinguish actual report entry from referenced viewer HTML", async () => {
    const helper = await import("./fixtures/business-engine.ts");
    const classify = Reflect.get(helper, "businessArtifactRole");
    assert.equal(typeof classify, "function");
    for (const path of ["html/index.html", "report.html"]) assert.equal(classify(path), "MAIN_HTML");
    for (const path of ["html/trace/index.html", "html/trace/snapshot.html", "html/data/attachment.html"])
        assert.equal(classify(path), "DATA");
    assert.equal(classify("playwright.json"), "JSON");
    assert.equal(classify("case/trace.zip"), "TRACE");
});

/**
 * The real small directory retains private configuration and its paired compilation cache, using the same
 * endpoint marker to check that operational input does not pose as a delivery file; copies into reports, forged
 * cache directories, corrupted sources, referenced caches, and Traces inside caches must all retrigger scanning,
 * and a positive must not be excluded by directory name.
 */
test(
    "business artifact walk separates proven private input cache and still rejects delivered copies and references",
    { skip: process.platform === "win32" },
    async () => {
        const { visitBusinessArtifacts } = await import("./fixtures/business-engine.ts");
        const root = await mkdtemp(join(await realpath(tmpdir()), "veriq-cache-role-"));
        const work = join(root, "work"),
            tmp = join(root, "tmp"),
            marker = "ws://127.0.0.1:12345/private-operational-test-marker";
        try {
            await mkdir(work, { mode: 0o700 });
            await mkdir(tmp, { mode: 0o700 });
            const config = join(work, "playwright.config.mjs"),
                source = `export default ${JSON.stringify({ use: { connectOptions: { wsEndpoint: marker } } })};`;
            await writeFile(config, source, { mode: 0o600 });
            const canonical = await realpath(config),
                hash = createHash("sha1").update(canonical).digest("hex").slice(0, 10);
            const cache = join(tmp, `playwright-transform-cache-${process.geteuid?.()}`, hash.slice(0, 2));
            await mkdir(cache, { recursive: true, mode: 0o700 });
            const stem = `${hash}_abcdef0_playwrightconfig`,
                js = join(cache, stem + ".js"),
                map = join(cache, stem + ".map");
            const code = `// ${createHash("sha1").update(source).digest("hex")}\n${source}`;
            const mapping = JSON.stringify({
                version: 3,
                sources: [canonical],
                sourcesContent: [source],
                names: [],
                mappings: "",
            });
            await writeFile(js, code, { mode: 0o600 });
            await writeFile(map, mapping, { mode: 0o600 });
            await writeFile(join(tmp, "playwright.json"), '{"safe":true}', { mode: 0o600 });
            let inventoryFiles = 0,
                inventoryBytes = 0,
                reference: (bytes: Buffer) => boolean = () => false;
            const seen: string[] = [];
            const inspect = async (bytes: Buffer, name: string) => {
                seen.push(name);
                if (bytes.includes(marker) || reference(bytes)) throw new Error("PRIVATE_ENDPOINT_DISCLOSURE");
            };
            const walk = () =>
                visitBusinessArtifacts(tmp, work, inspect, (inventory) => {
                    inventoryFiles = inventory.files;
                    inventoryBytes = inventory.bytes;
                    reference = inventory.containsReference;
                    assert.equal(inventory.sha256.length, inventory.files);
                });
            await walk();
            assert.equal(inventoryFiles, 2);
            assert.equal(inventoryBytes, Buffer.byteLength(code + mapping));
            assert.deepEqual(seen, ["playwright.json"]);
            assert.ok(Buffer.byteLength(source + code + mapping) < 16 * 1024);
            const alias = join(root, "work-alias");
            await symlink(work, alias);
            await visitBusinessArtifacts(tmp, alias, inspect, (inventory) => assert.equal(inventory.files, 2));
            await assert.rejects(
                visitBusinessArtifacts(tmp, work, inspect, () => {
                    const replacement = join(cache, "replacement.js");
                    writeFileSync(replacement, code, { mode: 0o600 });
                    renameSync(replacement, js);
                }),
                /OPERATIONAL_INPUT_CHANGED/,
            );
            await assert.rejects(
                visitBusinessArtifacts(tmp, work, inspect, () => {
                    writeFileSync(config, source + " ");
                }),
                /OPERATIONAL_INPUT_CHANGED/,
            );
            await writeFile(config, source);
            const data = join(tmp, "html", "data");
            await mkdir(data, { recursive: true, mode: 0o700 });
            for (const original of [js, map]) {
                const copy = join(data, "attachment");
                await copyFile(original, copy);
                await assert.rejects(walk(), /PRIVATE_ENDPOINT_DISCLOSURE/);
                await unlink(copy);
            }
            const disguised = join(data, `playwright-transform-cache-${process.geteuid?.()}`, hash.slice(0, 2));
            await mkdir(disguised, { recursive: true, mode: 0o700 });
            await copyFile(map, join(disguised, stem + ".map"));
            await assert.rejects(walk(), /PRIVATE_ENDPOINT_DISCLOSURE/);
            await rm(join(data, `playwright-transform-cache-${process.geteuid?.()}`), {
                recursive: true,
            });
            for (const [path, corrupt, original] of [
                [map, mapping.replace(source.replaceAll('"', '\\"'), "OTHER_SOURCE"), mapping],
                [js, code.replace(/^\/\/ [a-f0-9]{40}/, "// invalid"), code],
            ] as const) {
                await writeFile(path, corrupt);
                await assert.rejects(walk(), /PRIVATE_ENDPOINT_DISCLOSURE/);
                await writeFile(path, original);
            }
            await unlink(map);
            await assert.rejects(walk(), /PRIVATE_ENDPOINT_DISCLOSURE/);
            await symlink(config, map);
            await assert.rejects(walk(), /PRIVATE_ENDPOINT_DISCLOSURE/);
            await unlink(map);
            await writeFile(map, mapping, { mode: 0o600 });
            await writeFile(join(cache, "trace.zip"), marker);
            await assert.rejects(walk(), /PRIVATE_ENDPOINT_DISCLOSURE/);
            assert.ok(seen.some((path) => path.endsWith("/trace.zip")));
            await unlink(join(cache, "trace.zip"));
            for (const value of [js, stem + ".map", encodeURIComponent(map), Buffer.from(js).toString("base64")]) {
                await writeFile(join(data, "reference.txt"), value);
                await assert.rejects(walk(), /PRIVATE_ENDPOINT_DISCLOSURE/);
            }
            await unlink(join(data, "reference.txt"));
            assert.equal(reference(Buffer.from(JSON.stringify({ source: js }))), true);
            assert.equal(reference(Buffer.from("safe decoded archive member")), false);
            await walk();
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    },
);

test("failed artifact observation preserves actual resource exit facts and blocks delivery", async () => {
    const { createServer } = await import("node:http");
    const helper = await import("./fixtures/business-engine.ts");
    const observe = Reflect.get(helper, "observeBusinessExit");
    assert.equal(typeof observe, "function");
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
        const facts = { code: 1, signal: null };
        const exit = new Promise<typeof facts>((resolve) => server.close(() => resolve(facts)));
        const observation = observe(exit, async () => {
            throw new Error("private-unprinted-source");
        });
        assert.equal(await observation.exited, facts);
        assert.throws(() => observation.assertClean(), /BUSINESS_ARTIFACT_SCAN_FAILED/);
        assert.equal(server.listening, false);
    } finally {
        if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});

/**
 * Real HTTP observation stays within resources owned by this run, and a scan fault must be absorbed immediately by
 * the sticky gate rather than derived into an exit rejection; the old patch is restored only after observation
 * completes, and the next patch may take ownership only after finalization, verifying that an asynchronous parse
 * failure cannot cross the test boundary and overwrite a later case's functions.
 */
test("business observation settles before owned patch restoration and the next fixture", async () => {
    const { createServer } = await import("node:http");
    const { observeBusinessExit } = await import("./fixtures/business-engine.ts");
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>((resolve) => {
        entered = resolve;
    });
    const server = createServer((_request, response) => {
        release = () => response.end();
        entered();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const target = { patch: "original" },
        facts = { code: 1, signal: null };
    target.patch = "first";
    const observation = observeBusinessExit(Promise.resolve(facts), async () => {
        await fetch(origin);
        throw new Error("OBSERVATION_TEST_FAILURE");
    });
    let derivedRejected = false;
    const derived = observation.exited.then(
        () => {},
        () => {
            derivedRejected = true;
        },
    );
    const cleanup = (async () => {
        try {
            return await Promise.allSettled([observation.exited]);
        } finally {
            target.patch = "original";
        }
    })();
    try {
        await started;
        assert.equal(target.patch, "first");
        release();
        const settled = await cleanup;
        await derived;
        assert.equal(settled[0]!.status, "fulfilled");
        assert.equal(derivedRejected, false);
        assert.throws(() => observation.assertClean(), /BUSINESS_ARTIFACT_SCAN_FAILED/);
        assert.equal(target.patch, "original");
        target.patch = "next";
        await Promise.resolve();
        assert.equal(target.patch, "next");
    } finally {
        release?.();
        await cleanup;
        await derived;
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
});
