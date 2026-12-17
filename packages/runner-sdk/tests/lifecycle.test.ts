import { requirePresent } from "@veriq/contracts/required";
import { afterAll, beforeAll, expect, it } from "vitest";
import { executeCase } from "../src/index.js";
import { analyze } from "../../compiler/src/index.js";
import { asset, id, snapshot } from "../../compiler/tests/helpers.js";
import { fixture } from "./helpers.js";
import type { LifecycleProvider } from "../src/index.js";
import type { CaseDslV1, ExecutionSnapshotV1 } from "@veriq/contracts";
let f: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => {
    f = await fixture();
});
afterAll(async () => {
    await f.close();
});
const fixtureAsset = () =>
    asset(3, "FIXTURE", {
        schemaVersion: "1.0",
        prepare: { method: "POST", path: "/prepare" },
        query: { method: "GET", path: "/query" },
        cleanup: { method: "POST", path: "/cleanup" },
        inputSchema: { type: "object" },
        outputSchema: {
            type: "object",
            required: ["code"],
            properties: { code: { type: "string" } },
            additionalProperties: false,
        },
        ttlSeconds: 60,
    });
function input() {
    const source = snapshot([{ id: "open", action: "goto", path: "/" }], [fixtureAsset()], {
        fixtureVersionId: id(3),
    });
    const execution = {
        schemaVersion: "1.0",
        workspaceId: source.workspaceId,
        runId: id(11),
        caseExecutionId: id(12),
        caseVersionId: id(1),
        assetSourceHash: source.sourceHash,
        environmentVersionId: id(13),
        environment: {
            ...f.options.environment,
            roles: [
                {
                    roleKey: "reader",
                    authAdapterVersionId: id(14),
                    secretRef: "reader",
                    secretVersionId: id(15),
                },
            ],
        },
        roleKey: "reader",
        browser: "chromium",
        variables: {},
        secretVersions: [{ secretRef: "reader", versionId: id(15) }],
        namespace: "attempt",
        attemptNo: 1,
    } satisfies ExecutionSnapshotV1;
    return { source, plan: requirePresent(analyze(source).cases[0]), execution };
}
it("requires both fixture lifecycle operations before authentication or business execution", async () => {
    const { source, plan, execution } = input();
    let authenticated = false;
    const r = await executeCase(plan, source, {
        page: f.page,
        execution,
        lifecycle: {
            authenticate: async () => {
                authenticated = true;
                return { identityId: "test" };
            },
        },
    });
    expect(r.errorCode).toBe("FIXTURE_PROVIDER_REQUIRED");
    expect(authenticated).toBe(false);
    expect(r.steps).toEqual([]);
});
it.each(["success", "prepare-failure", "invalid-output", "cleanup-failure"] as const)(
    "records real lifecycle boundaries and compensates %s",
    async (mode) => {
        const { source, plan, execution } = input();
        let cleaned = false,
            cleanupToken: unknown;
        const lifecycle: LifecycleProvider = {
            authenticate: async () => ({ identityId: "test" }),
            prepare: async () => {
                if (mode === "prepare-failure") throw new Error("PREPARE_FAILED");
                return {
                    variables: { code: mode === "invalid-output" ? 12 : "attempt" },
                    cleanupToken: "cleanup-1",
                };
            },
            cleanup: async (_fixture, token) => {
                cleaned = true;
                cleanupToken = token;
                if (mode === "cleanup-failure") throw new Error("CLEANUP_FAILED");
            },
        };
        const r = await executeCase(plan, source, {
            page: f.page,
            execution,
            lifecycle,
        });
        expect(cleaned).toBe(true);
        expect(cleanupToken).toBe(mode === "prepare-failure" ? undefined : "cleanup-1");
        expect(r.outcome).toBe(mode === "success" ? "PASSED" : "ERROR");
        expect(r.cleanupStatus).toBe(mode === "cleanup-failure" ? "FAILED" : "SUCCEEDED");
        if (mode === "invalid-output") {
            expect(r.errorCode).toBe("FIXTURE_OUTPUT_INVALID");
            expect(r.steps).toEqual([]);
        }
    },
);
it("cancelled business action settles observers and still runs fixture cleanup", async () => {
    const other = await fixture();
    try {
        const { source, plan, execution } = input();
        plan.steps = [
            {
                step: {
                    id: "blocked",
                    action: "click",
                    target: "name",
                    observers: [{ id: "missing", method: "POST", path: "/never", timeoutMs: 10000 }],
                    afterAssertions: [],
                },
                sourcePath: "/steps/0",
                before: [],
                responseAssertions: [
                    {
                        assertion: {
                            id: "status",
                            type: "httpStatus",
                            source: "response:missing",
                            operator: "equals",
                            expected: 200,
                            severity: "BLOCK",
                            expectedSource: "REQ",
                        },
                        parameters: [],
                        sourcePath: "/assert",
                    },
                ],
                after: [],
            },
        ];
        execution.environment = {
            ...execution.environment,
            baseURL: other.origin,
            apiBaseURL: other.origin,
            allowedOrigins: [other.origin],
        };
        const controller = new AbortController();
        let cleaned = false;
        const emitter = other.page as unknown as import("node:events").EventEmitter;
        const running = executeCase(plan, source, {
            page: other.page,
            execution,
            signal: controller.signal,
            lifecycle: {
                authenticate: async () => ({ identityId: "test" }),
                prepare: async () => ({
                    variables: { code: "x" },
                    cleanupToken: "token",
                }),
                cleanup: async () => {
                    cleaned = true;
                },
            },
        });
        await expect.poll(() => emitter.listenerCount("response")).toBeGreaterThan(0);
        controller.abort();
        const r = await running;
        expect(r.outcome).toBe("CANCELLED");
        expect(cleaned).toBe(true);
        expect(r.cleanupStatus).toBe("SUCCEEDED");
        expect(emitter.listenerCount("response")).toBe(0);
    } finally {
        await other.close();
    }
});
it("rejects resolved fixture input before authentication and passes explicit input separately", async () => {
    const { source, plan, execution } = input();
    const fixture = requirePresent(source.assets.find((a) => a.kind === "FIXTURE"));
    if (fixture.kind !== "FIXTURE") throw Error();
    fixture.document.inputSchema = {
        type: "object",
        properties: { name: { type: "string", minLength: 2 } },
        required: ["name"],
        additionalProperties: false,
    };
    plan.document.initialVariables = { private: "string" };
    plan.document.fixtureInput = { name: "{{vars.private}}" };
    const { rehash } = await import("../../compiler/tests/helpers.js");
    rehash(source);
    execution.assetSourceHash = source.sourceHash;
    expect(analyze(source).issues).toEqual([]);
    execution.variables = { private: 42 };
    let authenticated = false;
    const lifecycle: LifecycleProvider = {
        authenticate: async () => {
            authenticated = true;
            return { identityId: "test" };
        },
        prepare: async (_fixture, context) => {
            expect(context.fixtureInput).toEqual({ name: "Ada" });
            expect(context.execution.variables).toEqual({ private: "Ada" });
            return { variables: { code: "ok" }, cleanupToken: "secret-cleanup" };
        },
        cleanup: async () => {},
    };
    const invalid = await executeCase(plan, source, {
        page: f.page,
        execution,
        lifecycle,
    });
    expect(invalid.errorCode).toBe("INITIAL_VARIABLES_INVALID");
    execution.variables = {};
    expect((await executeCase(plan, source, { page: f.page, execution, lifecycle })).errorCode).toBe(
        "INITIAL_VARIABLES_INVALID",
    );
    expect(authenticated).toBe(false);
    execution.variables = { private: "A" };
    expect((await executeCase(plan, source, { page: f.page, execution, lifecycle })).errorCode).toBe(
        "FIXTURE_INPUT_INVALID",
    );
    expect(authenticated).toBe(false);
    execution.variables = { private: "Ada" };
    expect((await executeCase(plan, source, { page: f.page, execution, lifecycle })).outcome).toBe("PASSED");
});
it.each([false, true])(
    "core protects generic cleanup tokens before ordinary projection (invalid output: %s)",
    async (invalidOutput) => {
        const { source, execution } = input();
        const secret = "generic-cleanup-token-protected";
        f.responses.set("/cleanup-echo", { token: secret });
        const caseAsset = requirePresent(source.assets.find((a) => a.kind === "CASE"));
        if (caseAsset.kind !== "CASE") throw Error();
        caseAsset.document.steps = [
            {
                id: "echo",
                action: "apiRequest",
                method: "GET",
                path: "/cleanup-echo",
                observers: [
                    {
                        id: "echoed",
                        method: "GET",
                        path: "/cleanup-echo",
                        window: { mode: "UNTIL_ACTION_SETTLED", quietMs: 0 },
                    },
                ],
                afterAssertions: [
                    {
                        id: "token",
                        type: "responseField",
                        source: "response:echoed",
                        pointer: "/token",
                        operator: "notEquals",
                        expected: "public",
                        severity: "BLOCK",
                        expectedSource: "REQ-cleanup-secret",
                    },
                ],
            },
        ];
        const { rehash } = await import("../../compiler/tests/helpers.js");
        rehash(source);
        execution.assetSourceHash = source.sourceHash;
        const analysis = analyze(source);
        expect(analysis.issues).toEqual([]);
        const events: unknown[] = [];
        let cleaned: unknown;
        const result = await executeCase(requirePresent(analysis.cases[0]), source, {
            page: f.page,
            execution,
            redact: (value) => value,
            emit: async (event) => {
                events.push(event);
            },
            lifecycle: {
                authenticate: async () => ({ identityId: "reader" }),
                prepare: async () => ({
                    variables: { code: invalidOutput ? 42 : "ok" },
                    cleanupToken: secret,
                }),
                cleanup: async (_fixture, token) => {
                    cleaned = token;
                },
            },
        });
        expect(cleaned).toBe(secret);
        expect(result.cleanupStatus).toBe("SUCCEEDED");
        expect(result.outcome).toBe(invalidOutput ? "ERROR" : "PASSED");
        expect(JSON.stringify(result)).not.toContain(secret);
        expect(JSON.stringify(events)).not.toContain(secret);
        if (invalidOutput) {
            expect(result.errorCode).toBe("FIXTURE_OUTPUT_INVALID");
            expect(result.steps).toEqual([]);
        } else {
            expect(requirePresent(requirePresent(result.steps[0]).assertions[0]).actual).toEqual({
                present: true,
                value: "[REDACTED]",
            });
        }
    },
);

it.each(["SUCCESS", "FAILURE", "CANCELLED", "LEASE_LOST", "CLEANUP_FAILED", "BOTH_FAILED"] as const)(
    "executes only the %s page cleanup before fixture cleanup",
    async (condition) => {
        const other = await fixture();
        try {
            const { source, execution } = input();
            const doc = source.assets[0];
            if (doc.kind !== "CASE") throw Error();
            const lifecycle: Required<NonNullable<CaseDslV1["lifecycle"]>> = {
                prepare: [{ id: "before", action: "goto", path: "/prepare-browser" }],
                cleanup: [
                    { on: "SUCCESS", steps: [{ id: "on-success", action: "goto", path: "/clean-success" }] },
                    { on: "FAILURE", steps: [{ id: "on-failure", action: "goto", path: "/clean-failure" }] },
                    { on: "CANCELLED", steps: [{ id: "on-cancel", action: "goto", path: "/clean-cancelled" }] },
                ],
            };
            doc.document.lifecycle = lifecycle;
            const cancelled = condition === "CANCELLED" || condition === "LEASE_LOST";
            const wrongURL = {
                id: "wrongURL",
                timeoutMs: 100,
                type: "url",
                source: "page",
                operator: "contains",
                expected: "/never-there",
                severity: "BLOCK",
                expectedSource: "REQ",
            } as const;
            if (condition === "FAILURE") doc.document.steps[0].afterAssertions = [wrongURL];
            if (condition === "CLEANUP_FAILED")
                requirePresent(lifecycle.cleanup[0]).steps[0].afterAssertions = [wrongURL];
            if (condition === "BOTH_FAILED") {
                requirePresent(lifecycle.prepare[0]).afterAssertions = [wrongURL];
                requirePresent(lifecycle.cleanup[1]).steps[0].afterAssertions = [wrongURL];
            }
            const { rehash } = await import("../../compiler/tests/helpers.js");
            rehash(source);
            execution.assetSourceHash = source.sourceHash;
            execution.environment = {
                ...execution.environment,
                baseURL: other.origin,
                apiBaseURL: other.origin,
                allowedOrigins: [other.origin],
            };
            const analysis = analyze(source);
            expect(analysis.issues).toEqual([]);
            const controller = new AbortController();
            const order: string[] = [];
            const skipped: string[] = [];
            other.hooks.set("/prepare-browser", async () => {
                order.push("page prepare");
            });
            const businessFailed = condition === "FAILURE" || condition === "BOTH_FAILED";
            const path = cancelled ? "/clean-cancelled" : businessFailed ? "/clean-failure" : "/clean-success";
            other.hooks.set(path, async () => {
                order.push("page cleanup");
            });
            const plan = requirePresent(analysis.cases[0]);
            const result = await executeCase(plan, source, {
                page: other.page,
                execution,
                signal: controller.signal,
                ...(condition === "LEASE_LOST" ? { cleanupSignal: AbortSignal.abort() } : {}),
                redact: (v) => v,
                onEvent: async (event) => {
                    if (event.type === "STEP_FINISHED" && event.result.status === "SKIPPED") skipped.push(event.stepId);
                    if (event.type === "STEP_STARTED" && event.stepId === plan.steps[0]?.step.id) {
                        order.push("main");
                        if (cancelled) controller.abort();
                    }
                },
                lifecycle: {
                    authenticate: async () => {
                        order.push("authentication");
                        return { identityId: "reader" };
                    },
                    prepare: async () => {
                        order.push("fixture prepare");
                        return { variables: { code: "test" }, cleanupToken: "token" };
                    },
                    cleanup: async () => {
                        order.push("fixture cleanup");
                    },
                },
            });
            expect(result.businessOutcome).toBe(cancelled ? "CANCELLED" : businessFailed ? "FAILED" : "PASSED");
            const cleanupFailed =
                condition === "LEASE_LOST" || condition === "CLEANUP_FAILED" || condition === "BOTH_FAILED";
            if (condition === "BOTH_FAILED") {
                expect(result.errorCode).toBe("PAGE_PREPARE_FAILED");
                expect(skipped).toEqual([requirePresent(plan.steps[0]).step.id]);
            }
            expect(result.cleanupStatus).toBe(cleanupFailed ? "FAILED" : "SUCCEEDED");
            expect(result.cleanupErrorCode).toBe(
                condition === "LEASE_LOST"
                    ? "PAGE_CLEANUP_UNAVAILABLE"
                    : cleanupFailed
                      ? "PAGE_CLEANUP_FAILED"
                      : undefined,
            );
            expect(order).toEqual([
                "authentication",
                "fixture prepare",
                "page prepare",
                ...(condition === "BOTH_FAILED" ? [] : ["main"]),
                ...(condition === "LEASE_LOST" ? [] : ["page cleanup"]),
                "fixture cleanup",
            ]);
            expect(other.requests.filter((r) => r.path.startsWith("/clean")).map((r) => r.path)).toEqual(
                condition === "LEASE_LOST" ? [] : [path],
            );
        } finally {
            await other.close();
        }
    },
);

it.each(["success", "failure", "absent", "multiple", "later"] as const)(
    "isolates cleanup bindings on %s",
    async (mode) => {
        const { source, execution } = input();
        const version = requirePresent(source.assets[0]);
        if (version.kind !== "CASE") throw Error();
        const hasValue = mode === "success" || mode === "later";
        const failed = mode !== "success" && mode !== "absent";
        execution.namespace = "run_AC-12";
        version.document.fixtureInput = { prefix: "{{vars.veriqToken}}" };
        version.document.lifecycle = {
            prepare: [
                {
                    id: "seed",
                    action: "goto",
                    path: "/seed/{{vars.veriqNamespace}}",
                    observers: [{ id: "seed", method: "GET", path: "/seed/run_AC-12" }],
                    extract: [
                        { to: "seedKey", source: "response:seed", pointer: "/id", required: true, valueType: "string" },
                    ],
                },
            ],
            cleanup: [
                {
                    on: failed ? "FAILURE" : "SUCCESS",
                    steps: [
                        { id: "remove", action: "apiRequest", method: "DELETE", path: "/items/{{vars.itemKey}}" },
                        { id: "verify", action: "goto", path: "/check/{{vars.seedKey}}/{{vars.veriqToken}}" },
                    ],
                },
            ],
        };
        version.document.steps = [
            {
                id: "create",
                action: "goto",
                path: "/result/{{vars.veriqToken}}",
                observers: [{ id: "result", method: "GET", path: "/result/ac12" }],
                extract: [
                    {
                        to: "itemKey",
                        source: "response:result",
                        pointer: "/key",
                        required: mode !== "absent",
                        valueType: "string",
                    },
                ],
            },
        ];
        const failingStep = {
            id: "mismatch",
            action: "reload",
            failurePolicy: "CONTINUE",
            afterAssertions: [
                {
                    id: "wrong",
                    type: "url",
                    source: "page",
                    operator: "contains",
                    expected: "/not-visited",
                    severity: "BLOCK",
                    expectedSource: "REQ",
                    timeoutMs: 100,
                },
            ],
        } satisfies CaseDslV1["steps"][number];
        if (mode === "multiple") version.document.steps.unshift(failingStep);
        if (mode === "later") version.document.steps.push(failingStep);
        f.responses.set("/result/ac12", hasValue ? { key: "xyz" } : {});
        const { rehash } = await import("../../compiler/tests/helpers.js");
        const compiled = analyze(rehash(source));
        expect(compiled.issues).toEqual([]);
        execution.assetSourceHash = source.sourceHash;
        const offset = f.requests.length;
        const events: unknown[] = [];
        const result = await executeCase(requirePresent(compiled.cases[0]), source, {
            page: f.page,
            execution,
            redact: (v) => v,
            onEvent: async (e) => {
                events.push(e);
            },
            lifecycle: {
                authenticate: async () => ({ identityId: "test" }),
                prepare: async (_, context) => {
                    expect(context.fixtureInput).toEqual({ prefix: "ac12" });
                    return { variables: { code: "ok" }, cleanupToken: "opaque" };
                },
                cleanup: async () => {},
            },
        });
        const requests = f.requests.slice(offset);
        expect(result.cleanupStatus).toBe("SUCCEEDED");
        expect(result.businessOutcome).toBe(failed ? "FAILED" : "PASSED");
        expect(requests.filter((r) => r.method === "DELETE").map((r) => r.path)).toEqual(
            hasValue ? ["/items/xyz"] : [],
        );
        expect(requests.some((r) => r.path === "/check/saved-1/ac12")).toBe(true);
        if (!hasValue) {
            const skipped = result.steps.find((s) => s.status === "SKIPPED");
            expect(skipped).toBeDefined();
            expect(skipped?.blockedByStepId).toBe(failed ? result.steps[1]?.id : undefined);
            if (mode === "multiple") expect(skipped?.blockedByAssertionId).toBe(result.steps[1]?.assertions[0]?.id);
            expect(events).toContainEqual(
                expect.objectContaining({
                    type: "STEP_FINISHED",
                    stepId: skipped?.id,
                    result: expect.objectContaining({ status: "SKIPPED" }),
                }),
            );
        }
    },
);

it("matches a catalog role name against the attempt suffix without changing the catalog", async () => {
    const { source, execution } = input();
    const version = requirePresent(source.assets[0]);
    if (version.kind !== "CASE") throw Error();
    delete version.document.fixtureVersionId;
    source.assets = [
        version,
        asset(2, "ELEMENT_CATALOG", {
            schemaVersion: "1.0",
            elements: [{ key: "control", locator: { by: "role", role: "button", name: "{{vars.veriqToken}}" } }],
        }),
    ];
    version.document.steps = [
        { id: "open", action: "goto", path: "/" },
        { id: "select", action: "click", target: "control" },
    ];
    const { rehash } = await import("../../compiler/tests/helpers.js");
    const compiled = analyze(rehash(source));
    expect(compiled.issues).toEqual([]);
    execution.assetSourceHash = source.sourceHash;
    await f.page.route(f.origin + "/", async (route) => {
        await route.fulfill({
            contentType: "text/html",
            body: '<button onclick="this.remove()">ab12</button><button>ab13</button>',
        });
    });
    try {
        const result = await executeCase(requirePresent(compiled.cases[0]), source, {
            page: f.page,
            execution: { ...execution, namespace: "run_AB12" },
            lifecycle: { authenticate: async () => ({ identityId: "test" }) },
        });
        expect(result.businessOutcome).toBe("PASSED");
        expect(await f.page.getByRole("button").allTextContents()).toEqual(["ab13"]);
    } finally {
        await f.page.unroute(f.origin + "/");
    }
});
