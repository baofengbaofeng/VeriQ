/**
 * These portable regressions drive only real asynchronous settlement and the shared diagnostic
 * codec and do not start a Mac controller or simulate system authorization; if settlement loses the
 * original error, omits cleanup, accepts private fields, or overwrites the first observation boundary,
 * the following behavioral assertions must fail directly.
 */
import { requirePresent } from "@veriq/contracts/required";
import test from "node:test";
import assert from "node:assert/strict";
import * as vault from "./fixtures/darwin-vault.ts";

/**
 * Dynamic access to the newly added API makes old source produce an explicit missing assertion
 * during the red-light phase instead of exiting early at module load; once the real implementation
 * is ready, every test still calls the same fixture function without a substitute settler or a copy
 * of the production algorithm.
 */
const settle = (...args: Parameters<typeof vault.settleDarwinCase>) => {
    assert.equal(typeof vault.settleDarwinCase, "function");
    return vault.settleDarwinCase(...args);
};
const frame = (value: unknown) => Buffer.from(JSON.stringify(value) + "\n");
const collect = (summary: unknown) =>
    vault.collectDarwinDiagnostics([Buffer.from("# VERIQ_D1_DIAGNOSTICS " + JSON.stringify(summary) + "\n")]);

/**
 * The four combinations separately check original object identity and execution order, cleanup is
 * called by the settler only once, and the key must be wiped first; the observer already has the
 * state after the body ends, so later cleanup cannot retroactively mask the original assertion
 * failure.
 */
for (const bodyFails of [false, true]) {
    for (const cleanupFails of [false, true]) {
        test(`settlement body=${bodyFails} cleanup=${cleanupFails}`, async () => {
            const primary = new Error("body");
            const secondary = new Error("cleanup");
            const key = Buffer.alloc(32, 17);
            const order: string[] = [];
            const observations: vault.DarwinCaseFacts[] = [];
            let failed = false;
            let thrown: unknown;
            try {
                await settle(
                    async () => {
                        await Promise.resolve();
                        order.push("body");
                        if (bodyFails) throw primary;
                    },
                    [
                        () => {
                            order.push("wipe");
                            key.fill(0);
                        },
                    ],
                    async () => {
                        assert.equal(observations.at(-1)?.bodyStatus, bodyFails ? "FAILED" : "PASSED");
                        order.push("cleanup");
                        assert.ok(key.every((byte) => byte === 0));
                        if (cleanupFails) throw secondary;
                    },
                    (facts) => {
                        observations.push(facts);
                    },
                );
            } catch (error) {
                failed = true;
                thrown = error;
            }
            assert.deepEqual(order, ["body", "wipe", "cleanup"]);
            assert.equal(failed, bodyFails || cleanupFails);
            if (failed) assert.equal(thrown, bodyFails ? primary : secondary);
            assert.deepEqual(observations.at(-1), {
                bodyStatus: bodyFails ? "FAILED" : "PASSED",
                cleanupStatus: cleanupFails ? "FAILED" : "PASSED",
                wipeStatus: "PASSED",
                primary: bodyFails ? "BODY" : cleanupFails ? "CLEANUP" : "NONE",
                secondary: bodyFails && cleanupFails ? "CLEANUP" : "NONE",
            });
        });
    }
}

/**
 * JavaScript allows throwing falsy values, and settlement status must be determined by an
 * independent flag rather than the truthiness of the thrown object; these probes retain the identity
 * of undefined, null, and false and confirm that wiping and cleanup still run after failure.
 */
for (const primary of [undefined, null, false]) {
    test(`settlement retains falsy thrown ${String(primary)}`, async () => {
        let caught = false;
        let wiped = 0;
        let cleaned = 0;
        try {
            await settle(
                async () => {
                    throw primary;
                },
                [
                    () => {
                        wiped++;
                    },
                ],
                async () => {
                    cleaned++;
                },
            );
        } catch (error) {
            caught = true;
            assert.equal(error, primary);
        }
        assert.equal(caught, true);
        assert.equal(wiped, 1);
        assert.equal(cleaned, 1);
    });
}

/**
 * A wipe callback failure must not abort the remaining keys or cleanup, and hostile accessors on
 * the observer and exception object must not affect the original result; the test verifies only the
 * finite source classification and does not read exception text, constructors, or stacks to generate
 * diagnostics.
 */
for (const bodyFails of [false, true]) {
    test(`wipe failure with observer isolation body=${bodyFails}`, async () => {
        const hostile = Object.defineProperties(
            {},
            {
                message: {
                    get() {
                        throw new Error("getter");
                    },
                },
                constructor: {
                    get() {
                        throw new Error("getter");
                    },
                },
            },
        );
        const wipeError = new Error("wipe");
        const order: string[] = [];
        const observations: vault.DarwinCaseFacts[] = [];
        await assert.rejects(
            settle(
                async () => {
                    if (bodyFails) throw hostile;
                },
                [
                    () => {
                        order.push("first");
                        throw wipeError;
                    },
                    () => {
                        order.push("second");
                    },
                ],
                async () => {
                    order.push("cleanup");
                    throw new Error("cleanup");
                },
                (facts) => {
                    observations.push(facts);
                    throw hostile;
                },
            ),
            (error) => error === (bodyFails ? hostile : wipeError),
        );
        assert.deepEqual(order, ["first", "second", "cleanup"]);
        assert.equal(observations.at(-1)?.wipeStatus, "FAILED");
        assert.equal(observations.at(-1)?.secondary, bodyFails ? "WIPE_AND_CLEANUP" : "CLEANUP");
    });
}

/**
 * The failure context receives only finite operations and already-returned helper facts, and later
 * exit or cleanup refusals cannot replace the first observation; a valid domain refusal still
 * remains a legal V1 reply, and only an assertion failure references it with an explicit body-boundary
 * source.
 */
test("first operation retains observed exit2 empty response across cleanup", () => {
    const filter = vault.createDarwinDiagnosticFilter();
    filter.operation("run", "GET");
    filter.helper(2, "EMPTY", false);
    filter.fail("CLOSED");
    filter.operation("cleanup", "UNKNOWN");
    filter.fail("REFUSED");
    const summary = filter.finish(1);
    assert.deepEqual(summary.operationContext, {
        operation: "run",
        verb: "GET",
        ordinal: 1,
        category: "HELPER",
        helperExit: 2,
        shape: "EMPTY",
        provenance: "CONTROLLER",
    });
    assert.equal(collect(summary).rejected, false);
});
test("valid domain refusal is only a body assertion boundary", () => {
    const filter = vault.createDarwinDiagnosticFilter();
    filter.operation("run", "SET");
    filter.helper(0, "PARSED_V1", true);
    filter.nodeCase({
        bodyStatus: "FAILED",
        cleanupStatus: "NOT_RECORDED",
        wipeStatus: "NOT_RECORDED",
        primary: "BODY",
        secondary: "NONE",
    });
    filter.operation("cleanup", "UNKNOWN");
    filter.fail("REFUSED");
    const summary = filter.finish(1);
    assert.equal(summary.operationContext?.provenance, "BODY_BOUNDARY");
    assert.equal(summary.operationContext?.category, "BODY");
    assert.equal(summary.operationContext?.helperExit, 0);
    assert.equal(summary.operationContext?.shape, "PARSED_V1");
});

/**
 * Invalid arguments and observer accessors only reduce completeness without leaking input or
 * throwing into the business code, and caller code keeps running after the command counter is
 * exhausted; these tests exercise the actual shared filter rather than having the test assemble
 * another similar exported implementation.
 */
test("unknown operations getters and ordinal exhaustion stop metadata safely", () => {
    const filter = vault.createDarwinDiagnosticFilter();
    filter.operation("SECRET_CANARY", "SECRET_CANARY");
    filter.helper(256, "SECRET_CANARY", false);
    const getterFilter = vault.createDarwinDiagnosticFilter();
    let getterCalls = 0;
    const hostile = Object.defineProperty(
        {
            cleanupStatus: "NOT_RECORDED",
            wipeStatus: "NOT_RECORDED",
            primary: "NONE",
            secondary: "NONE",
        },
        "bodyStatus",
        {
            enumerable: true,
            get() {
                getterCalls++;
                throw new Error("getter");
            },
        },
    );
    assert.doesNotThrow(() => getterFilter.nodeCase(hostile as vault.DarwinCaseFacts));
    assert.equal(getterCalls, 1);
    assert.equal(getterFilter.finish(1).rejected, true);
    const summary = filter.finish(1);
    assert.equal(summary.rejected, true);
    assert.equal(summary.incomplete, true);
    assert.ok(!JSON.stringify(summary).includes("SECRET_CANARY"));
    const exhausted = vault.createDarwinDiagnosticFilter();
    for (let ordinal = 0; ordinal < 65536; ordinal++) exhausted.operation("lock", "UNKNOWN");
    exhausted.fail("REFUSED");
    const end = exhausted.finish(1);
    assert.equal(end.incomplete, true);
    assert.equal(end.rejected, true);
    assert.equal(end.operationContext, undefined);
});

/**
 * Legacy summaries remain valid and unknown fields must be rejected in the real collector, with
 * finite Node sources and native records kept independent; every malformed input is fed to the
 * validator through the public JSON path, avoiding testing only some private validation function and
 * missing the exported route.
 */
test("strict optional case and operation schema roundtrips and rejects private facts", () => {
    const filter = vault.createDarwinDiagnosticFilter();
    filter.push(frame({ schemaVersion: 1, stage: "CREATE_REPLY", state: "passed" }));
    filter.operation("run", "DELETE");
    filter.helper(2, "EMPTY", false);
    filter.nodeCase({
        bodyStatus: "FAILED",
        cleanupStatus: "FAILED",
        wipeStatus: "PASSED",
        primary: "BODY",
        secondary: "CLEANUP",
    });
    filter.close(null, "SIGKILL");
    const summary = filter.finish(1);
    const result = collect(summary);
    assert.deepEqual(result.fixtures, [summary]);
    assert.equal(result.rejected, false);
    for (const mutation of [
        { nodeCase: { ...summary.nodeCase, path: "SECRET_CANARY" } },
        { nodeCase: { ...summary.nodeCase, bodyStatus: "ok" } },
        { nodeCase: { ...summary.nodeCase, bodyStatus: "PASSED" } },
        { operationContext: { ...summary.operationContext, ordinal: "1" } },
        { operationContext: { ...summary.operationContext, ordinal: 0 } },
        { operationContext: { ...summary.operationContext, ordinal: 65536 } },
        { operationContext: { ...summary.operationContext, helperExit: 256 } },
        { operationContext: { ...summary.operationContext, helperExit: -1 } },
        { operationContext: { ...summary.operationContext, helperExit: "2" } },
        { operationContext: { ...summary.operationContext, helperExit: null } },
        { operationContext: { ...summary.operationContext, ordinal: 1.5 } },
        { operationContext: { ...summary.operationContext, verb: "get" } },
        { operationContext: { ...summary.operationContext, category: "SECRET_CANARY" } },
        { nodeCase: null },
        { nodeCase: { ...summary.nodeCase, secondary: "NONE" } },
        { nodeCase: { ...summary.nodeCase, wipeStatus: "NOT_RECORDED" } },
        { operationContext: { ...summary.operationContext, shape: "V1 secret" } },
        { operationContext: { ...summary.operationContext, operation: "SECRET_CANARY" } },
        { operationContext: { ...summary.operationContext, provenance: "NATIVE" } },
        { operationContext: { ...summary.operationContext, extra: true } },
        { config: "SECRET_CANARY" },
    ]) {
        const invalid = collect({ ...summary, ...mutation });
        assert.equal(invalid.rejected, true);
        assert.equal(invalid.fixtures.length, 0);
        assert.ok(!JSON.stringify(invalid).includes("SECRET_CANARY"));
    }
    const { nodeCase: _node, operationContext: _operation, ...legacy } = summary;
    assert.equal(collect(legacy).rejected, false);
});

/**
 * The summary uses the existing five-hundred-twelve-byte reserve, and two normal
 * fifty-four-record fixtures still fit within the sixteen-KiB total budget; native single-line,
 * single-fixture, and record-count limits keep their original values, and over-limit input must
 * retain a rejection or incomplete marker without expanding the budget.
 */
test("worst finite summaries and healthy54 records retain original caps", () => {
    const summaries = [1, 2].map((ordinal) => {
        const filter = vault.createDarwinDiagnosticFilter();
        for (let index = 0; index < 54; index++)
            filter.push(
                frame({
                    schemaVersion: 1,
                    stage: "KEYCHAIN_STAT",
                    state: "passed",
                    regularFile: true,
                    ownerMatches: true,
                    privateMode: true,
                }),
            );
        for (let index = 0; index < 65535; index++) filter.operation("read-denial", "UNKNOWN");
        filter.fail("EXIT_UNCONFIRMED");
        filter.nodeCase({
            bodyStatus: "FAILED",
            cleanupStatus: "NOT_RECORDED",
            wipeStatus: "NOT_RECORDED",
            primary: "BODY",
            secondary: "NONE",
        });
        filter.close(null, "SIGSEGV");
        const summary = filter.finish(ordinal);
        const { records, ...header } = summary;
        assert.ok(Buffer.byteLength(JSON.stringify({ ...header, records: [] })) <= 512);
        assert.equal(records.length, 54);
        assert.ok(Buffer.byteLength(JSON.stringify(summary)) <= 8192);
        return summary;
    });
    const output = vault.collectDarwinDiagnostics(
        summaries.map((summary) => Buffer.from("VERIQ_D1_DIAGNOSTICS " + JSON.stringify(summary) + "\n")),
    );
    assert.equal(output.fixtures.length, 2);
    assert.ok(Buffer.byteLength(JSON.stringify(output.fixtures)) <= 16384);
    const filter = vault.createDarwinDiagnosticFilter();
    for (let i = 0; i < 100; i++) filter.push(Buffer.from("x".repeat(513) + "\n"));
    const summary = filter.finish(1);
    assert.equal(summary.rejected, true);
    assert.equal(summary.incomplete, true);
});

/**
 * The inclusive bounds of valid exit codes and all three existing reply shapes round-trip through
 * the actual collector, and controller refusals that cannot obtain a helper exit value remain unknown;
 * a malicious oversized line and the ninety-seventh record each trigger their original limit, so one
 * limit cannot mask the failure of another.
 */
test("finite returned facts and independent line record fixture caps", () => {
    for (const code of [0, 2, 255, "UNKNOWN"]) {
        for (const shape of ["EMPTY", "PARSED_V1", "INVALID", "UNKNOWN"]) {
            const filter = vault.createDarwinDiagnosticFilter();
            filter.operation("run", "GET");
            filter.helper(code, shape, false);
            const summary = filter.finish(1);
            assert.equal(summary.operationContext?.helperExit, code);
            assert.equal(summary.operationContext?.shape, shape);
            assert.deepEqual(collect(summary).fixtures, [summary]);
        }
    }
    const refusal = vault.createDarwinDiagnosticFilter();
    refusal.operation("lock", "UNKNOWN");
    refusal.fail("REFUSED");
    assert.equal(refusal.finish(1).operationContext?.helperExit, "UNKNOWN");
    const limit = vault.createDarwinDiagnosticFilter();
    for (let index = 0; index < 97; index++) limit.push(frame({ schemaVersion: 1, stage: "RANDOM", state: "passed" }));
    const end = limit.finish(1);
    assert.equal(end.records.length, 96);
    assert.equal(end.incomplete, true);
    const oversized = { ...end, records: Array(97).fill(end.records[0]) };
    assert.equal(collect(oversized).rejected, true);
    assert.equal(collect({ ...end, operationContext: "x".repeat(8193) }).rejected, true);
});

/**
 * Helper facts may attach only to an actual run call, and other controller operations have no
 * child-process exit value or reply shape they can borrow; the production filter must reject this
 * contradictory combination before export rather than waiting for a workflow consumer to discover it
 * and treat it as incomplete.
 */
test("producer rejects helper metadata on a non-helper operation", () => {
    const filter = vault.createDarwinDiagnosticFilter();
    filter.operation("lock", "UNKNOWN");
    filter.helper(2, "EMPTY", false);
    const summary = filter.finish(1);
    assert.equal(summary.rejected, true);
    assert.equal(summary.incomplete, true);
    assert.equal(summary.operationContext, undefined);
    assert.equal(collect(summary).rejected, false);
});

/**
 * Workflow consumers must independently reject helper exit values and reply shapes carried by
 * non-run operations, and a source category other than HELPER cannot be used to slip through;
 * every negative case goes through the real JSON collector, and a legal unknown context must still
 * round-trip, preventing producer hardening from leaving consumer-side evidence contradictions.
 */
for (const operation of [
    "lock",
    "create",
    "race",
    "unlock",
    "seed",
    "remove",
    "unchanged",
    "read-denial",
    "cleanup",
    "UNKNOWN",
]) {
    test(`collector rejects helper facts for non-run ${operation}`, () => {
        const summary = vault.createDarwinDiagnosticFilter().finish(1);
        for (const category of ["REFUSED", "CLOSED", "BODY"]) {
            const context = {
                operation,
                verb: "UNKNOWN",
                ordinal: 1,
                category,
                helperExit: "UNKNOWN",
                shape: "UNKNOWN",
                provenance: category === "BODY" ? "BODY_BOUNDARY" : "CONTROLLER",
            };
            const candidate = {
                ...summary,
                operationContext: context,
                ...(category === "BODY"
                    ? {
                          nodeCase: {
                              bodyStatus: "FAILED",
                              cleanupStatus: "NOT_RECORDED",
                              wipeStatus: "NOT_RECORDED",
                              primary: "BODY",
                              secondary: "NONE",
                          },
                      }
                    : {}),
            };
            assert.deepEqual(collect(candidate).fixtures, [candidate]);
            for (const facts of [
                { helperExit: 2, shape: "EMPTY" },
                { helperExit: 2, shape: "UNKNOWN" },
                { helperExit: "UNKNOWN", shape: "EMPTY" },
                { helperExit: "UNKNOWN", shape: "PARSED_V1" },
                { helperExit: "UNKNOWN", shape: "INVALID" },
            ]) {
                const rejected = collect({
                    ...candidate,
                    operationContext: { ...context, ...facts },
                });
                assert.equal(rejected.rejected, true);
                assert.deepEqual(rejected.fixtures, []);
            }
        }
    });
}

/**
 * Native operations use an independent OP namespace to record the current substage and cannot
 * borrow the Node command ordinal or helper exit fields; these samples pass directly through stream
 * filtering, summary export, and workflow collection, and a missing record only means not yet observed
 * rather than implying any system call result.
 */
const seedStages = [
    "input",
    "account",
    "key",
    "policy",
    "trusted",
    "array",
    "access",
    "extra-trusted",
    "extra-array",
    "acl",
    "auth",
    "add",
    "helper-start",
    "helper-collect",
    "helper-frame",
    "helper-decode",
    "read",
    "read-type",
    "value",
    "snapshot-match",
    "snapshot-shape",
    "snapshot-item",
    "snapshot-access",
    "snapshot-export",
    "cipher-open",
    "cipher-stat",
    "cipher-read",
];
const denialStages = [
    "baseline",
    "status-before",
    "helper-start",
    "event-before",
    "event-denied",
    "event-after",
    "helper-collect",
    "helper-frame",
    "status-after",
    "unchanged-guard",
    "read",
    "read-type",
    "snapshot-match",
    "snapshot-shape",
    "snapshot-item",
    "snapshot-access",
    "snapshot-export",
    "cipher-open",
    "cipher-stat",
    "cipher-read",
];
const nativeRecord = (nativeOperation = "seed", substage = "input", state = "failed", facts = {}) => ({
    schemaVersion: 1,
    stage: "OP",
    state,
    nativeOperation,
    substage,
    ...facts,
});
const nativeSummary = (record: unknown) => {
    const filter = vault.createDarwinDiagnosticFilter();
    filter.push(frame(record));
    return filter.finish(1);
};
for (const [operation, stages] of [
    ["seed", seedStages],
    ["read-denial", denialStages],
] as const) {
    test(`native ${operation} substages roundtrip without inferred facts`, () => {
        for (const substage of stages) {
            const record = nativeRecord(operation, substage);
            const summary = nativeSummary(record);
            assert.equal(summary.rejected, false, substage);
            assert.deepEqual(summary.records, [record]);
            assert.deepEqual(collect(summary).fixtures, [summary]);
            assert.equal(summary.operationContext, undefined);
        }
    });
}
test("native entered-only remains incomplete with unknown terminal and helper", () => {
    const filter = vault.createDarwinDiagnosticFilter();
    filter.operation("read-denial", "UNKNOWN");
    filter.push(frame(nativeRecord("read-denial", "baseline", "entered")));
    filter.fail("REFUSED");
    filter.close(null, "SIGKILL");
    const summary = filter.finish(1);
    assert.equal(summary.rejected, false);
    assert.equal(summary.incomplete, true);
    assert.equal(summary.records.length, 1);
    assert.equal(summary.operationContext?.helperExit, "UNKNOWN");
    assert.equal(summary.operationContext?.shape, "UNKNOWN");
    assert.deepEqual(collect(summary).fixtures, [summary]);
});

/**
 * Numeric facts may appear only in the substage that actually executed the corresponding call,
 * booleans correspond only to their original predicates, and event classifications do not carry read
 * bytes; boundary values and omittable facts are verified through the real collector, ensuring
 * consumers do not fill unknown with type coercion or stale-stage state.
 */
test("native optional returned facts accept exact finite boundaries", () => {
    const records = [
        ...[-2147483648, 0, 2147483647].map((osStatus) => nativeRecord("seed", "trusted", "failed", { osStatus })),
        ...[0, 2147483647].map((errno) => nativeRecord("seed", "cipher-open", "failed", { errno })),
        ...[false, true].map((predicate) => nativeRecord("seed", "value", "failed", { predicate })),
        ...["poll-error", "read-error"].map((eventFailure) =>
            nativeRecord("read-denial", "event-denied", "failed", { eventFailure, errno: 5 }),
        ),
        ...["eof", "marker", "deadline"].map((eventFailure) =>
            nativeRecord("read-denial", "event-before", "failed", { eventFailure }),
        ),
        nativeRecord("seed", "done", "passed"),
        nativeRecord("read-denial", "done", "passed"),
    ];
    for (const record of records) {
        const summary = nativeSummary(record);
        assert.equal(summary.rejected, false);
        assert.deepEqual(summary.records, [record]);
        assert.deepEqual(collect(summary).fixtures, [summary]);
    }
});
test("native codec rejects incompatible states stages facts and coerced values", () => {
    const invalid = [
        nativeRecord("run"),
        nativeRecord("seed", "baseline"),
        nativeRecord("read-denial", "add"),
        nativeRecord("seed", "SECRET_CANARY"),
        nativeRecord("seed", "trusted", "entered"),
        nativeRecord("seed", "input", "passed"),
        nativeRecord("seed", "done", "failed"),
        nativeRecord("seed", "input", "entered", { predicate: true }),
        nativeRecord("seed", "done", "passed", { osStatus: 0 }),
        nativeRecord("seed", "trusted", "failed", { errno: 5 }),
        nativeRecord("seed", "cipher-open", "failed", { osStatus: 0 }),
        nativeRecord("seed", "value", "failed", { predicate: 1 }),
        nativeRecord("seed", "access", "failed", { predicate: true }),
        nativeRecord("seed", "trusted", "failed", { osStatus: "0" }),
        ...[null, 2147483648, -2147483649, 0.5].map((osStatus) =>
            nativeRecord("seed", "trusted", "failed", { osStatus }),
        ),
        ...[-1, 2147483648, "5", null].map((errno) => nativeRecord("seed", "cipher-read", "failed", { errno })),
        nativeRecord("read-denial", "event-after", "failed", { eventFailure: "poll-error" }),
        nativeRecord("read-denial", "event-after", "failed", { eventFailure: "eof", errno: 0 }),
        nativeRecord("read-denial", "event-after", "failed", { errno: 5 }),
        nativeRecord("read-denial", "event-after", "failed", { eventFailure: "SECRET_CANARY" }),
        nativeRecord("seed", "helper-collect", "failed", { eventFailure: "deadline" }),
        nativeRecord("seed", "input", "failed", { created: true }),
        nativeRecord("seed", "input", "failed", { provenance: "CONTROLLER" }),
        nativeRecord("seed", "input", "failed", { helperExit: 2 }),
        { schemaVersion: 1, stage: "OP", state: "failed" },
        { ...nativeRecord(), stage: "KEYCHAIN_STAT" },
        { ...nativeRecord(), nativeOperation: null },
    ];
    const legacy = vault.createDarwinDiagnosticFilter().finish(1);
    for (const record of invalid) {
        const summary = nativeSummary(record);
        assert.equal(summary.rejected, true, JSON.stringify(record));
        assert.deepEqual(summary.records, []);
        const output = collect({ ...legacy, records: [record] });
        assert.equal(output.rejected, true, JSON.stringify(record));
        assert.deepEqual(output.fixtures, []);
        assert.ok(!JSON.stringify(output).includes("SECRET_CANARY"));
    }
});

/**
 * Native failures and Node body and cleanup facts are preserved separately, and the last
 * successful operation must not borrow the status code of an earlier stage; the test uses actual
 * export results to check missing fields and the canonical rebuild order, while confirming diagnostic
 * observation did not turn a valid domain refusal into a helper fault.
 */
test("native facts remain separate from primary body secondary cleanup and canonical output", () => {
    const filter = vault.createDarwinDiagnosticFilter();
    filter.push(frame(nativeRecord("seed", "input", "entered")));
    const failed = nativeRecord("seed", "acl", "failed", { osStatus: -25293 });
    filter.push(frame(Object.fromEntries(Object.entries(failed).reverse())));
    filter.operation("seed", "UNKNOWN");
    filter.fail("REFUSED");
    filter.nodeCase({
        bodyStatus: "FAILED",
        cleanupStatus: "FAILED",
        wipeStatus: "PASSED",
        primary: "BODY",
        secondary: "CLEANUP",
    });
    filter.operation("cleanup", "UNKNOWN");
    filter.fail("CLOSED");
    filter.close(null, "SIGKILL");
    const summary = filter.finish(1);
    assert.equal(summary.rejected, false);
    assert.equal(summary.firstFailure, "REFUSED");
    assert.equal(summary.operationContext?.operation, "seed");
    assert.equal(summary.operationContext?.helperExit, "UNKNOWN");
    assert.equal(summary.nodeCase?.secondary, "CLEANUP");
    assert.deepEqual(collect(summary).fixtures, [summary]);
    assert.equal(JSON.stringify(summary.records[1]), JSON.stringify(failed));
    const fresh = nativeSummary(nativeRecord("seed", "helper-frame"));
    assert.equal(fresh.rejected, false);
    assert.deepEqual(Object.keys(requirePresent(fresh.records[0])), [
        "schemaVersion",
        "stage",
        "state",
        "nativeOperation",
        "substage",
    ]);
});
test("native privacy rejects every unapproved field on both codec paths", () => {
    const legacy = vault.createDarwinDiagnosticFilter().finish(1);
    for (const key of [
        "config",
        "key",
        "value",
        "password",
        "uuid",
        "account",
        "principal",
        "path",
        "helperText",
        "error",
        "uid",
        "gid",
        "mode",
        "env",
        "frame",
    ]) {
        const record = nativeRecord("seed", "input", "failed", { [key]: "SECRET_CANARY" });
        const summary = nativeSummary(record);
        assert.equal(summary.rejected, true);
        assert.ok(!JSON.stringify(summary).includes("SECRET_CANARY"));
        const output = collect({ ...legacy, records: [record] });
        assert.equal(output.rejected, true);
        assert.ok(!JSON.stringify(output).includes("SECRET_CANARY"));
    }
});

/**
 * Two healthy dedicated cases add sixteen and four observations respectively, and old
 * creation/cleanup records pass through the shared budget together with the maximum finite summary;
 * this proves only the encoding limits of synthetic records and does not mean the Objective-C++
 * producer or real keychain operations have executed on this machine.
 */
test("native legal worst case74 and case62 fit unchanged fixture and job caps", () => {
    const stages = [
        "STARTUP",
        "NO_UI",
        "RECEIVE",
        "CREATE_STATE",
        "LIVE_UID_LOGIN",
        "LIVE_SECURITY_SESSION",
        "LIVE_SESSION_BITS",
        "ATTEST_DISPOSABLE",
        "ATTEST_ACK",
        "ATTEST_UID",
        "ATTEST_LOGIN",
        "ATTEST_SESSION",
        "HELPER_REALPATH",
        "HELPER_NAME",
        "HELPER_STAT",
        "RANDOM",
        "DIRECTORY",
        "DIRECTORY_BIND",
        "KEYCHAIN_CREATE",
        "KEYCHAIN_PATH",
        "KEYCHAIN_BIND",
        "KEYCHAIN_MODE",
        "KEYCHAIN_IDENTITY",
        "KEYCHAIN_STAT",
        "CREATE_REPLY",
        "CLEANUP_DELETE",
        "CLEANUP_DIRECTORY",
    ];
    const summaries = [1, 2].map((fixture) => {
        const filter = vault.createDarwinDiagnosticFilter();
        let nativeBytes = 0;
        const push = (record: object) => {
            const bytes = frame(record);
            assert.ok(bytes.length <= 512);
            nativeBytes += bytes.length;
            filter.push(bytes);
        };
        for (const stage of stages) {
            push({
                schemaVersion: 1,
                stage,
                state: "entered",
                ...(["CREATE_STATE", "KEYCHAIN_CREATE", "CLEANUP_DELETE"].includes(stage)
                    ? { created: true, storeReferencePresent: true }
                    : {}),
            });
            push({
                schemaVersion: 1,
                stage,
                state: "passed",
                ...([
                    "NO_UI",
                    "LIVE_SECURITY_SESSION",
                    "RANDOM",
                    "KEYCHAIN_CREATE",
                    "KEYCHAIN_PATH",
                    "CLEANUP_DELETE",
                ].includes(stage)
                    ? { osStatus: 0 }
                    : {}),
                ...(["CREATE_STATE", "KEYCHAIN_CREATE", "CLEANUP_DELETE"].includes(stage)
                    ? { created: true, storeReferencePresent: true }
                    : {}),
                ...(stage === "KEYCHAIN_STAT" ? { regularFile: true, ownerMatches: true, privateMode: true } : {}),
            });
        }
        for (let index = 0; index < (fixture === 1 ? 8 : 2); index++) {
            const operation = fixture === 2 && index === 1 ? "read-denial" : "seed";
            push(nativeRecord(operation, operation === "seed" ? "input" : "baseline", "entered"));
            // The longest failure terminal state is used for budget pressure; even though the real healthy
            // terminal state only contains done, all records must still be retained within the original budget,
            // and shorter normal output must not be relied upon to mask truncation or fact loss on failure.
            push(
                operation === "seed"
                    ? nativeRecord(operation, "helper-frame", "failed", {
                          predicate: false,
                          controllerExit: "NON_NORMAL_OR_UNKNOWN",
                          controllerReply: "KNOWN_V1_STATUS",
                      })
                    : nativeRecord(operation, "event-denied", "failed", {
                          eventFailure: "poll-error",
                          errno: 2147483647,
                      }),
            );
        }
        push(nativeRecord("remove", "input", "entered"));
        push(nativeRecord("remove", "item-delete", "failed", { osStatus: -2147483648 }));
        push(
            helperRecord("inspection", {
                phase: "done",
                lookupStatus: 0,
                readStatus: 0,
                array: true,
                unique: true,
                data32: true,
                encoding: true,
            }),
        );
        push(
            helperRecord("denial", {
                phase: "done",
                lookupStatus: 0,
                array: true,
                unique: true,
                beforeStatus: -2147483648,
                readStatus: -2147483648,
                afterStatus: -2147483648,
                unlockedBefore: false,
                unlockedAfter: false,
            }),
        );
        for (let index = 0; index < 65535; index++) filter.operation("read-denial", "UNKNOWN");
        filter.fail("EXIT_UNCONFIRMED");
        filter.nodeCase({
            bodyStatus: "FAILED",
            cleanupStatus: "FAILED",
            wipeStatus: "FAILED",
            primary: "BODY",
            secondary: "WIPE_AND_CLEANUP",
        });
        filter.close(null, "SIGSEGV");
        const summary = filter.finish(fixture);
        assert.equal(summary.rejected, false);
        assert.equal(summary.incomplete, false);
        assert.equal(summary.records.length, fixture === 1 ? 74 : 62);
        assert.ok(nativeBytes <= 8192);
        assert.ok(Buffer.byteLength(JSON.stringify(summary)) <= 8192);
        assert.deepEqual(collect(summary).fixtures, [summary]);
        console.log(
            JSON.stringify({
                fixture,
                nativeBytes,
                summaryBytes: Buffer.byteLength(JSON.stringify(summary)),
                records: summary.records.length,
            }),
        );
        return summary;
    });
    const output = vault.collectDarwinDiagnostics(
        summaries.map((summary) => Buffer.from("VERIQ_D1_DIAGNOSTICS " + JSON.stringify(summary) + "\n")),
    );
    assert.equal(output.rejected, false);
    assert.equal(output.fixtures.length, 2);
    assert.ok(Buffer.byteLength(JSON.stringify(output.fixtures)) <= 16384);
});

/**
 * Boundaries of different native operations must be settled independently, and a later seed
 * terminal state cannot close an earlier missing denial observation terminal; the creation phase also
 * cannot close the operation phase, so after a sudden process exit, incomplete facts are still
 * explicitly retained even if other legal records appear.
 */
test("native terminal cannot close another operation entered boundary", () => {
    const filter = vault.createDarwinDiagnosticFilter();
    filter.push(frame(nativeRecord("read-denial", "baseline", "entered")));
    filter.push(frame(nativeRecord("seed", "done", "passed")));
    filter.push(frame({ schemaVersion: 1, stage: "CLEANUP_DELETE", state: "passed" }));
    filter.close(0, null);
    const summary = filter.finish(1);
    assert.equal(summary.rejected, false);
    assert.equal(summary.incomplete, true);
    assert.deepEqual(collect(summary).fixtures, [summary]);
});

/**
 * Helper read facts must pass through the real shared filter and workflow consumer, with a fixed
 * source and acceptance of only the first selected call; synthetic states verify only numeric
 * conventions and privacy rejection and cannot be interpreted as this machine having executed a
 * system query or proving real authorization succeeded.
 */
const helperRecord = (read = "inspection", helper: object | null = { phase: "entry" }, transport = "AVAILABLE") => ({
    schemaVersion: 1,
    stage: "HR",
    state: "observed",
    source: "NATIVE_CONTROLLER",
    read,
    admission: "FIRST",
    transport,
    ...(helper ? { helper: { source: "TEST_HELPER", ...helper } } : {}),
});
const helperRecords = [
    ...["entry", "no-ui", "store", "status", "permission", "account", "dispatch"].map((phase) =>
        helperRecord("inspection", { phase }),
    ),
    helperRecord("inspection", { phase: "read", readStatus: -50 }),
    helperRecord("inspection", { phase: "array", readStatus: 0, array: false }),
    helperRecord("inspection", { phase: "unique", readStatus: 0, array: true, unique: false }),
    helperRecord("inspection", {
        phase: "data32",
        readStatus: 0,
        array: true,
        unique: true,
        data32: false,
    }),
    helperRecord("inspection", {
        phase: "encoding",
        readStatus: 0,
        array: true,
        unique: true,
        data32: true,
        encoding: false,
    }),
    helperRecord("inspection", {
        phase: "done",
        readStatus: 0,
        array: true,
        unique: true,
        data32: true,
        encoding: true,
    }),
    helperRecord("denial", { phase: "channel" }),
    helperRecord("denial", { phase: "before", beforeStatus: -2147483648 }),
    helperRecord("denial", { phase: "read", beforeStatus: 0, readStatus: 2147483647 }),
    helperRecord("denial", { phase: "after", beforeStatus: 0, readStatus: 0, afterStatus: -50 }),
    helperRecord("denial", {
        phase: "done",
        beforeStatus: 0,
        readStatus: -25293,
        afterStatus: 0,
        unlockedBefore: true,
        unlockedAfter: true,
    }),
    ...["MISSING", "REJECTED", "INCOMPLETE"].map((transport) => helperRecord("inspection", null, transport)),
];
for (const [index, record] of helperRecords.entries()) {
    test(`helper evidence canonical finite record ${index}`, () => {
        const filter = vault.createDarwinDiagnosticFilter();
        filter.push(frame(record));
        filter.close(0, null);
        const summary = filter.finish(1);
        assert.equal(summary.rejected, false);
        assert.deepEqual(summary.records, [record]);
        assert.deepEqual(collect(summary).fixtures, [summary]);
        assert.equal(summary.incomplete, record.transport !== "AVAILABLE");
    });
}

test("controller reply and exit remain native observations", () => {
    for (const controllerExit of [0, 2, 255, "NON_NORMAL_OR_UNKNOWN"]) {
        for (const controllerReply of ["EMPTY", "OK_FRAME_SHAPE", "KNOWN_V1_STATUS", "OTHER"]) {
            const record = nativeRecord("seed", "helper-frame", "failed", {
                predicate: false,
                controllerExit,
                controllerReply,
            });
            const filter = vault.createDarwinDiagnosticFilter();
            filter.operation("seed", "UNKNOWN");
            filter.push(frame(record));
            filter.fail("REFUSED");
            filter.close(0, null);
            const summary = filter.finish(1);
            assert.equal(summary.rejected, false);
            assert.deepEqual(summary.records, [record]);
            assert.equal(summary.operationContext?.helperExit, "UNKNOWN");
            assert.equal(summary.operationContext?.shape, "UNKNOWN");
            assert.deepEqual(collect(summary).fixtures, [summary]);
        }
    }
});

test("helper codec rejects coerced extras inconsistent phase and provenance", () => {
    const legacy = vault.createDarwinDiagnosticFilter().finish(1);
    const candidates = [
        { ...helperRecords[0], source: "TEST_HELPER" },
        { ...helperRecords[0], admission: "LATER" },
        { ...helperRecords[0], read: "get" },
        { ...helperRecords[0], transport: "MISSING" },
        helperRecord("inspection", { phase: "read", readStatus: "0" }),
        helperRecord("inspection", { phase: "read", readStatus: true }),
        helperRecord("inspection", { phase: "read", readStatus: 2147483648 }),
        helperRecord("inspection", { phase: "read", readStatus: 0.5 }),
        helperRecord("inspection", { phase: "entry", readStatus: 0 }),
        helperRecord("inspection", { phase: "array", readStatus: -50, array: true }),
        helperRecord("inspection", { phase: "unique", readStatus: 0, array: false, unique: true }),
        helperRecord("inspection", { phase: "done", readStatus: 0 }),
        helperRecord("inspection", { phase: "array", readStatus: 0, array: 1 }),
        helperRecord("inspection", { phase: "channel" }),
        helperRecord("denial", { phase: "array", array: false }),
        helperRecord("denial", {
            phase: "done",
            beforeStatus: -50,
            readStatus: 0,
            afterStatus: 0,
            unlockedBefore: true,
            unlockedAfter: true,
        }),
        helperRecord("denial", {
            phase: "done",
            beforeStatus: 0,
            readStatus: 0,
            afterStatus: -50,
            unlockedBefore: true,
            unlockedAfter: true,
        }),
        nativeRecord("seed", "helper-frame", "failed", {
            controllerExit: "2",
            controllerReply: "EMPTY",
        }),
        nativeRecord("seed", "helper-frame", "failed", {
            controllerExit: 256,
            controllerReply: "OTHER",
        }),
        nativeRecord("seed", "read", "failed", { controllerExit: 0, controllerReply: "OTHER" }),
        nativeRecord("seed", "helper-frame", "failed", { controllerExit: 0 }),
        ...["key", "value", "account", "path", "error", "env", "frame", "marker", "response"].flatMap((key) => [
            { ...helperRecords[0], [key]: "SECRET_CANARY" },
            helperRecord("inspection", { phase: "entry", [key]: "SECRET_CANARY" }),
        ]),
    ];
    for (const record of candidates) {
        const summary = nativeSummary(record);
        assert.equal(summary.rejected, true);
        assert.deepEqual(summary.records, []);
        const output = collect({ ...legacy, records: [record] });
        assert.equal(output.rejected, true);
        assert.ok(!JSON.stringify(output).includes("SECRET_CANARY"));
    }
});

test("helper admission rejects duplicates and maintains primary cleanup truth", () => {
    const filter = vault.createDarwinDiagnosticFilter();
    filter.operation("read-denial", "UNKNOWN");
    filter.fail("REFUSED");
    filter.push(frame(helperRecords[17]));
    filter.push(frame(helperRecords[17]));
    filter.nodeCase({
        bodyStatus: "FAILED",
        wipeStatus: "PASSED",
        cleanupStatus: "FAILED",
        primary: "BODY",
        secondary: "CLEANUP",
    });
    filter.close(null, "SIGKILL");
    const summary = filter.finish(1);
    assert.equal(summary.records.length, 1);
    assert.equal(summary.rejected, true);
    assert.equal(summary.incomplete, true);
    assert.equal(summary.operationContext?.operation, "read-denial");
    assert.equal(summary.nodeCase?.secondary, "CLEANUP");
    assert.equal(collect({ ...summary, records: [helperRecords[17], helperRecords[17]] }).rejected, true);
});

/**
 * Synthetic read successes and different denial errors are passed only as real field values, and
 * the controller must not rewrite a non-denial status into a pass; chunking, oversized input, and
 * extra sources must also pass through the same export filter, and the original candidate buffer is
 * wiped on every path.
 */
test("helper raw status conventions fragmentation overflow and canonical provenance", () => {
    for (const readStatus of [0, -50, -25293, -25308, -25315, -2147483648, 2147483647]) {
        const record = helperRecord("denial", {
            phase: "done",
            beforeStatus: 0,
            readStatus,
            afterStatus: 0,
            unlockedBefore: true,
            unlockedAfter: true,
        });
        const filter = vault.createDarwinDiagnosticFilter();
        const bytes = frame(Object.fromEntries(Object.entries(record).reverse()));
        for (let index = 0; index < bytes.length; index += 7) {
            const chunk = Buffer.from(bytes.subarray(index, index + 7));
            filter.push(chunk);
            assert.ok(chunk.every((byte) => byte === 0));
        }
        filter.close(0, null);
        const summary = filter.finish(1);
        assert.equal(summary.rejected, false);
        assert.equal(summary.incomplete, false);
        assert.equal(summary.records[0]?.helper?.readStatus, readStatus);
        assert.equal(JSON.stringify(summary.records[0]), JSON.stringify(record));
        assert.deepEqual(collect(summary).fixtures, [summary]);
    }
    const filter = vault.createDarwinDiagnosticFilter();
    const malicious = Buffer.from("SECRET_CANARY".repeat(100) + "\n");
    filter.push(malicious);
    filter.push(frame(helperRecord()));
    filter.close(0, null);
    const summary = filter.finish(1);
    assert.equal(summary.rejected, true);
    assert.equal(summary.incomplete, true);
    assert.equal(summary.records.length, 1);
    assert.ok(malicious.every((byte) => byte === 0));
    assert.ok(!JSON.stringify(summary).includes("SECRET_CANARY"));
});

/**
 * Reference-anchored reads first prove the metadata query and the complete unique target, then
 * separately observe the secret read status; these records drive the actual shared filter and report
 * consumer, preserving legacy record compatibility while preventing a metadata authorization failure
 * from being mistaken for a system secret-read denial.
 */
test("reference lookup evidence preserves metadata failures and actual data status separately", () => {
    const metadata = { lookupStatus: 0, array: true, unique: true };
    for (const read of ["inspection", "denial"]) {
        const records = [
            { phase: "lookup" },
            ...[-50, -25293, -25308, -25315, -25300, 0].map((lookupStatus) => ({
                phase: "lookup",
                lookupStatus,
            })),
            { phase: "array", lookupStatus: 0 },
            { phase: "array", lookupStatus: 0, array: false },
            { phase: "unique", lookupStatus: 0, array: true },
            { phase: "unique", lookupStatus: 0, array: true, unique: false },
            ...(read === "inspection"
                ? [
                      { phase: "read", ...metadata },
                      { phase: "read", ...metadata, readStatus: -50 },
                      { phase: "data32", ...metadata, readStatus: 0, data32: false },
                      {
                          phase: "encoding",
                          ...metadata,
                          readStatus: 0,
                          data32: true,
                          encoding: false,
                      },
                      { phase: "done", ...metadata, readStatus: 0, data32: true, encoding: true },
                  ]
                : [
                      { phase: "before", ...metadata },
                      { phase: "before", ...metadata, beforeStatus: -50 },
                      { phase: "read", ...metadata, beforeStatus: 0 },
                      { phase: "after", ...metadata, beforeStatus: 0, readStatus: -25293 },
                      ...[0, -50, -25293, -25308, -25315].map((readStatus) => ({
                          phase: "done",
                          ...metadata,
                          beforeStatus: 0,
                          readStatus,
                          afterStatus: 0,
                          unlockedBefore: true,
                          unlockedAfter: true,
                      })),
                  ]),
        ];
        for (const helper of records) {
            const record = helperRecord(read, helper);
            const filter = vault.createDarwinDiagnosticFilter();
            filter.push(frame(record));
            filter.close(0, null);
            const summary = filter.finish(1);
            assert.equal(summary.rejected, false, JSON.stringify(helper));
            assert.deepEqual(summary.records, [record]);
            assert.deepEqual(collect(summary).fixtures, [summary]);
            if (["lookup", "array", "unique"].includes(helper.phase)) {
                assert.ok(!("readStatus" in requirePresent(requirePresent(summary.records[0]).helper)));
            }
        }
    }
});

/**
 * The new query path accepts only a finite prefix in actual execution order, and type errors,
 * missing success guards, and cross-stage states must all fail closed; explicit query facts cannot
 * mix with legacy-path rules, and extra secret fields must still not enter filtered records or
 * reports.
 */
test("reference lookup codec rejects incomplete target proof and mixed read provenance", () => {
    const metadata = { lookupStatus: 0, array: true, unique: true };
    const invalid = [
        { phase: "lookup", lookupStatus: true },
        { phase: "lookup", lookupStatus: "0" },
        { phase: "lookup", lookupStatus: 2147483648 },
        { phase: "lookup", lookupStatus: 0.5 },
        { phase: "lookup", lookupStatus: -25293, readStatus: -25293 },
        { phase: "lookup", lookupStatus: 0, array: true },
        { phase: "array", lookupStatus: -50, array: false },
        { phase: "array", lookupStatus: 0, array: 1 },
        { phase: "unique", lookupStatus: 0, array: false, unique: false },
        { phase: "unique", ...metadata, readStatus: 0 },
        { phase: "read", lookupStatus: 0, array: true, unique: false, readStatus: -25293 },
        { phase: "read", lookupStatus: -25293, array: true, unique: true, readStatus: -25293 },
        { phase: "read", lookupStatus: 0, readStatus: 0 },
        { phase: "data32", ...metadata, readStatus: -50, data32: true },
        { phase: "done", ...metadata, readStatus: 0, data32: false, encoding: true },
        { phase: "entry", lookupStatus: 0 },
        { phase: "channel", lookupStatus: 0 },
        { phase: "lookup", lookupStatus: 0, secret: "SECRET_CANARY" },
    ];
    for (const read of ["inspection", "denial"]) {
        for (const helper of invalid) {
            const record = helperRecord(read, helper);
            const summary = nativeSummary(record);
            assert.equal(summary.rejected, true, JSON.stringify(record));
            assert.deepEqual(summary.records, []);
            assert.ok(!JSON.stringify(collect(summary)).includes("SECRET_CANARY"));
        }
    }
    for (const helper of [
        {
            phase: "done",
            ...metadata,
            beforeStatus: -50,
            readStatus: -25293,
            afterStatus: 0,
            unlockedBefore: true,
            unlockedAfter: true,
        },
        {
            phase: "done",
            ...metadata,
            beforeStatus: 0,
            readStatus: -25293,
            afterStatus: -50,
            unlockedBefore: true,
            unlockedAfter: true,
        },
        { phase: "before", ...metadata, beforeStatus: 0, readStatus: -25293 },
    ])
        assert.equal(nativeSummary(helperRecord("denial", helper)).rejected, true);
});

/**
 * The first removal observation stores only the numeric value returned by the original delete
 * call, and neither a pre-call failure nor a mid-call non-return may fabricate a system state; the
 * real filter and report consumer together verify one entry and at most one terminal state, and
 * synthetic data is not interpreted as an executed native deletion.
 */
test("first remove status preserves pre-call unknown and exact original API results", () => {
    const entered = nativeRecord("remove", "input", "entered");
    const terminals = [
        nativeRecord("remove", "input", "failed"),
        nativeRecord("remove", "item-delete", "failed"),
        ...[-2147483648, -25293, -25308, -50, 2147483647].map((osStatus) =>
            nativeRecord("remove", "item-delete", "failed", { osStatus }),
        ),
        nativeRecord("remove", "item-delete", "passed", { osStatus: 0 }),
    ];
    for (const terminal of terminals) {
        const filter = vault.createDarwinDiagnosticFilter();
        filter.operation("remove", "UNKNOWN");
        filter.push(frame(entered));
        filter.push(frame(terminal));
        if (terminal.state === "failed") filter.fail("REFUSED");
        filter.close(0, null);
        const summary = filter.finish(1);
        assert.equal(summary.rejected, false);
        assert.equal(summary.incomplete, false);
        assert.deepEqual(summary.records, [entered, terminal]);
        assert.deepEqual(collect(summary).fixtures, [summary]);
        if (!("osStatus" in terminal)) assert.ok(!("osStatus" in requirePresent(summary.records[1])));
        if (terminal.state === "failed") assert.equal(summary.firstFailure, "REFUSED");
    }
    const summaries = [1, 2].map((fixture) => {
        const filter = vault.createDarwinDiagnosticFilter();
        filter.push(frame(entered));
        filter.close(null, "SIGKILL");
        const summary = filter.finish(fixture);
        assert.equal(summary.rejected, false);
        assert.equal(summary.incomplete, true);
        return summary;
    });
    const output = vault.collectDarwinDiagnostics(
        summaries.map((summary) => Buffer.from("VERIQ_D1_DIAGNOSTICS " + JSON.stringify(summary) + "\n")),
    );
    assert.deepEqual(output.fixtures, summaries);
    assert.equal(output.rejected, false);
});

/**
 * Deletion status may appear only in the original call substage, and success must be explicitly
 * zero; booleans or strings cannot impersonate a system integer. Illegal cross-stage fields,
 * duplicate entry terminals, and secret candidates pass through both the filter and direct report
 * consumption, so checking only the normal path cannot hide an admission hole.
 */
test("first remove codec rejects false completion malformed facts and duplicate admission", () => {
    const entered = nativeRecord("remove", "input", "entered");
    const passed = nativeRecord("remove", "item-delete", "passed", { osStatus: 0 });
    const invalid = [
        nativeRecord("remove", "item-delete", "entered"),
        nativeRecord("remove", "input", "entered", { osStatus: 0 }),
        nativeRecord("remove", "input", "failed", { osStatus: -50 }),
        nativeRecord("remove", "input", "passed"),
        nativeRecord("remove", "done", "passed"),
        nativeRecord("remove", "item-delete", "passed"),
        nativeRecord("remove", "item-delete", "passed", { osStatus: -50 }),
        nativeRecord("remove", "item-delete", "failed", { osStatus: 0 }),
        ...["-50", true, false, null, -2147483649, 2147483648, 0.5].map((osStatus) =>
            nativeRecord("remove", "item-delete", "failed", { osStatus }),
        ),
        ...["errno", "predicate", "eventFailure", "controllerExit", "controllerReply", "account", "key"].map((key) =>
            nativeRecord("remove", "item-delete", "failed", { [key]: "SECRET_CANARY" }),
        ),
        nativeRecord("seed", "item-delete", "failed", { osStatus: -50 }),
        nativeRecord("read-denial", "item-delete", "failed", { osStatus: -50 }),
    ];
    const baseline = vault.createDarwinDiagnosticFilter().finish(1);
    for (const record of invalid) {
        const filter = vault.createDarwinDiagnosticFilter();
        filter.push(frame(entered));
        filter.push(frame(record));
        const summary = filter.finish(1);
        assert.equal(summary.rejected, true, JSON.stringify(record));
        assert.deepEqual(summary.records, [entered]);
        const output = collect({ ...baseline, records: [entered, record] });
        assert.equal(output.rejected, true);
        assert.ok(!JSON.stringify(output).includes("SECRET_CANARY"));
    }
    for (const records of [[passed], [entered, entered], [entered, passed, passed], [entered, passed, entered]]) {
        const filter = vault.createDarwinDiagnosticFilter();
        for (const record of records) filter.push(frame(record));
        const summary = filter.finish(1);
        assert.equal(summary.rejected, true);
        assert.ok(summary.records.length <= 2);
        assert.equal(collect({ ...baseline, records }).rejected, true);
    }
    assert.equal(collect({ ...baseline, incomplete: false, records: [entered] }).rejected, true);
});
