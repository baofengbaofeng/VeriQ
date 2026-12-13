import { requirePresent } from "@veriq/contracts/required";
import { beforeAll, afterAll, it, expect } from "vitest";
import * as sdk from "../src/index.js";
import { snapshot, id, asset } from "../../compiler/tests/helpers.js";
import { analyze } from "../../compiler/src/index.js";
import { fixture } from "./helpers.js";
import type { ExecutionSnapshotV1 } from "@veriq/contracts";
let f: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => {
    f = await fixture();
});
afterAll(async () => {
    await f.close();
});
function execution(source: ReturnType<typeof snapshot>): ExecutionSnapshotV1 {
    return {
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
        namespace: "attempt-1",
        attemptNo: 1,
    };
}
it("requires real authentication lifecycle integration rather than succeeding with an absent provider", async () => {
    expect(sdk).toHaveProperty("executeCase");
    const source = snapshot();
    const r = await sdk.executeCase(requirePresent(analyze(source).cases[0]), source, {
        page: f.page,
        execution: execution(source),
    });
    expect(r).toMatchObject({
        outcome: "ERROR",
        errorCode: "AUTH_PROVIDER_REQUIRED",
    });
});
it("runs compiler output with explicit lifecycle, returns steps and emits redacted evidence", async () => {
    expect(sdk).toHaveProperty("executeCase");
    const source = snapshot([
        {
            id: "open",
            action: "goto",
            path: "/",
            afterAssertions: [
                {
                    id: "url",
                    type: "url",
                    source: "page",
                    operator: "contains",
                    expected: "/",
                    severity: "BLOCK",
                    expectedSource: "REQ",
                },
            ],
        },
    ]);
    const events: unknown[] = [];
    const r = await sdk.executeCase(requirePresent(analyze(source).cases[0]), source, {
        page: f.page,
        execution: execution(source),
        lifecycle: { authenticate: async () => ({ identityId: "test-identity" }) },
        emit: async (e) => {
            events.push(e);
        },
        redact: (v) => v,
    });
    expect(r.outcome).toBe("PASSED");
    expect(r.steps[0]?.assertions[0]?.status).toBe("PASSED");
    expect(events.length).toBeGreaterThan(0);
});
it("rejects context source mismatch before authentication", async () => {
    expect(sdk).toHaveProperty("executeCase");
    const source = snapshot();
    const r = await sdk.executeCase(requirePresent(analyze(source).cases[0]), source, {
        page: f.page,
        execution: { ...execution(source), assetSourceHash: "0".repeat(64) },
    });
    expect(r.errorCode).toBe("EXECUTION_CONTEXT_MISMATCH");
});
it("blocks off-origin browser navigation redirects", async () => {
    expect(sdk).toHaveProperty("executeCase");
    const source = snapshot([{ id: "open", action: "goto", path: "/redirect" }]);
    const r = await sdk.executeCase(requirePresent(analyze(source).cases[0]), source, {
        page: f.page,
        execution: execution(source),
        lifecycle: { authenticate: async () => ({ identityId: "test" }) },
    });
    expect(r.outcome).toBe("FAILED");
    expect(f.page.url()).not.toContain("localhost:1");
});
it("WRITE cannot pass solely on HTTP 200 or missing checkpoint results", async () => {
    expect(sdk).toHaveProperty("executeCase");
    const source = snapshot();
    const plan = requirePresent(analyze(source).cases[0]);
    plan.document.kind = "WRITE";
    plan.persistenceCheckpointStepId = "absent";
    const r = await sdk.executeCase(plan, source, {
        page: f.page,
        execution: execution(source),
        lifecycle: { authenticate: async () => ({ identityId: "test" }) },
    });
    expect(r.outcome).toBe("FAILED");
    expect(r.errorCode).toBe("PERSISTENCE_CHECKPOINT_FAILED");
});
it.each([
    ["row", "PASSED"],
    ["absent", "ERROR"],
])("looks up %s through the calling CASE alias", async (key, outcome) => {
    const bindings = { reference: id(5) };
    const source = snapshot(
        [
            {
                id: "open",
                action: "goto",
                path: "/",
                afterAssertions: [
                    {
                        id: "call",
                        type: "template",
                        versionId: id(4),
                        parameters: { key },
                        severity: "WARN",
                        expectedSource: "policy",
                    },
                ],
            },
        ],
        [
            asset(4, "ASSERTION_TEMPLATE", {
                schemaVersion: "1.0",
                parameters: { key: "string" },
                assertions: [
                    {
                        id: "url",
                        type: "url",
                        source: "page",
                        operator: "contains",
                        severity: "BLOCK",
                        expectedSource: "policy",
                        datasetExpected: { alias: "reference", op: "field", key: "{{data.key}}", field: "path" },
                    },
                ],
            }),
            asset(5, "DATASET", {
                schemaVersion: "1.0",
                columns: { path: "string" },
                rows: [{ key: "row", values: { path: "/" } }],
            }),
        ],
        { datasetBindings: bindings },
    );
    const analysis = analyze(source);
    expect(analysis.issues).toEqual([]);
    const r = await sdk.executeCase(requirePresent(analysis.cases[0]), source, {
        page: f.page,
        execution: { ...execution(source), datasetBindings: bindings },
        lifecycle: { authenticate: async () => ({ identityId: "test-identity" }) },
    });
    expect(r.outcome).toBe(outcome);
    expect(r.steps[0]?.assertions[0]).toMatchObject({ status: outcome, expected: null, actual: { present: false } });
});
it.each([false, true])(
    "preserves a flow query ERROR when its next child is cancelled (wrapper=%s)",
    async (wrapper) => {
        const bindings = { reference: id(5) };
        const call = { id: "flow", action: "callFlow" as const, versionId: id(3) };
        const source = snapshot(
            [wrapper ? { ...call, versionId: id(4) } : call],
            [
                ...(wrapper ? [asset(4, "FLOW", { schemaVersion: "1.0", steps: [call] })] : []),
                asset(3, "FLOW", {
                    schemaVersion: "1.0",
                    steps: [
                        {
                            id: "lookup",
                            action: "goto",
                            path: "/",
                            failurePolicy: "CONTINUE",
                            beforeAssertions: [
                                {
                                    id: "missing",
                                    type: "url",
                                    source: "page",
                                    operator: "contains",
                                    severity: "WARN",
                                    expectedSource: "policy",
                                    datasetExpected: { alias: "reference", op: "field", key: "absent", field: "path" },
                                },
                            ],
                        },
                        { id: "cancel", action: "goto", path: "/" },
                    ],
                }),
                asset(5, "DATASET", {
                    schemaVersion: "1.0",
                    columns: { path: "string" },
                    rows: [{ key: "row", values: { path: "/" } }],
                }),
            ],
            { datasetBindings: bindings },
        );
        const analysis = analyze(source);
        expect(analysis.issues).toEqual([]);
        const plan = requirePresent(analysis.cases[0]);
        const flow = wrapper
            ? requirePresent(requirePresent(requirePresent(plan.steps[0]).children)[0])
            : requirePresent(plan.steps[0]);
        const cancelId = requirePresent(requirePresent(flow.children)[1]).step.id;
        const controller = new AbortController();
        const ctx = await requirePresent(f.page.context().browser()).newContext();
        try {
            const result = await sdk.executeCase(plan, source, {
                page: await ctx.newPage(),
                execution: { ...execution(source), datasetBindings: bindings },
                signal: controller.signal,
                lifecycle: { authenticate: async () => ({ identityId: "test-identity" }) },
                redact: (v) => v,
                onEvent: async (event) => {
                    if (event.type === "STEP_STARTED" && event.stepId === cancelId) controller.abort();
                },
            });
            const outer = requirePresent(result.steps[0]);
            const children = wrapper ? requirePresent(outer.children[0]).children : outer.children;
            expect(children.map((s) => s.status)).toEqual(["ERROR", "CANCELLED"]);
            expect(outer).toMatchObject({ status: "ERROR", cancelled: true });
            expect(result).toMatchObject({
                businessOutcome: "ERROR",
                outcome: "ERROR",
                errorCode: "DATASET_ROW_MISSING",
            });
        } finally {
            await ctx.close();
        }
    },
);
