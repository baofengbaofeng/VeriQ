import { requirePresent } from "@veriq/contracts/required";
import { it, expect } from "vitest";
import type { StepV1, AssertionV1, AssetSnapshotV1 } from "@veriq/contracts";
import { validate, analyze, resolveBinding, resolvePointer } from "../src/index.js";
import { id, asset, snapshot, rehash } from "./helpers.js";
const codes = (s: AssetSnapshotV1) => validate(s).map((x) => x.code);
const flow = (n: number, steps: StepV1[], parameters?: Record<string, string>) =>
    asset(n, "FLOW", {
        schemaVersion: "1.0",
        steps,
        ...(parameters ? { parameters } : {}),
    });
const business: AssertionV1 = {
    id: "business",
    type: "responseField",
    source: "response:save",
    pointer: "/code",
    operator: "equals",
    expected: 0,
    severity: "BLOCK",
    expectedSource: "API",
};
const fixture = (schema: unknown) =>
    asset(3, "FIXTURE", {
        schemaVersion: "1.0",
        prepare: { method: "POST", path: "/prepare" },
        query: { method: "GET", path: "/query" },
        cleanup: { method: "DELETE", path: "/cleanup" },
        inputSchema: { type: "object" },
        outputSchema: schema,
        ttlSeconds: 3600,
    });
it("supports fixture output declarations and nested property types", () =>
    expect(
        validate(
            snapshot(
                [
                    {
                        id: "fill",
                        action: "fill",
                        target: "name",
                        value: "{{vars.employee.name}}",
                    },
                ],
                [
                    fixture({
                        type: "object",
                        properties: {
                            employee: {
                                type: "object",
                                properties: { name: { type: "string" } },
                                required: ["name"],
                            },
                        },
                        required: ["employee"],
                    }),
                ],
                { fixtureVersionId: id(3) },
            ),
        ),
    ).toEqual([]));
it("rejects invalid fixture JSON Schema using Ajv", () =>
    expect(
        codes(
            snapshot(undefined, [fixture({ type: "object", properties: { x: { type: "nonsense" } } })], {
                fixtureVersionId: id(3),
            }),
        ),
    ).toContain("INVALID_JSON_SCHEMA"));
it("rejects remote schema references without fetching them", () =>
    expect(
        codes(
            snapshot(
                undefined,
                [
                    fixture({
                        type: "object",
                        properties: { x: { $ref: "https://evil.test/schema" } },
                    }),
                ],
                { fixtureVersionId: id(3) },
            ),
        ),
    ).toContain("INVALID_JSON_SCHEMA"));
it("checks type compatibility in nested scoped flow parameters", () => {
    const f = flow(3, [{ id: "fill", action: "fill", target: "name", value: "{{data.name}}" }], {
        name: "string",
    });
    expect(
        validate(
            snapshot(
                [
                    {
                        id: "call",
                        action: "callFlow",
                        versionId: id(3),
                        parameters: { name: "A" },
                    },
                ],
                [f],
            ),
        ),
    ).toEqual([]);
    expect(
        codes(
            snapshot(
                [
                    {
                        id: "call",
                        action: "callFlow",
                        versionId: id(3),
                        parameters: { name: 1 },
                    },
                ],
                [f],
            ),
        ),
    ).toContain("BINDING_TYPE_MISMATCH");
});
it("rejects missing and unknown flow parameters", () => {
    const f = flow(3, [{ id: "reload", action: "reload" }], { name: "string" });
    expect(
        codes(
            snapshot(
                [
                    {
                        id: "call",
                        action: "callFlow",
                        versionId: id(3),
                        parameters: { other: "A" },
                    },
                ],
                [f],
            ),
        ),
    ).toEqual(expect.arrayContaining(["MISSING_PARAMETER", "UNKNOWN_PARAMETER"]));
});
it("preserves callFlow wrapper listeners, assertions, extraction, children and bounded IDs", () => {
    const s = snapshot(
        [
            {
                id: "x".repeat(160),
                action: "callFlow",
                versionId: id(3),
                observers: [{ id: "save", method: "POST", path: "/save" }],
                afterAssertions: [business],
                extract: [
                    {
                        source: "response:save",
                        pointer: "/id",
                        to: "id",
                        required: true,
                        valueType: "string",
                    },
                ],
            },
        ],
        [
            flow(3, [
                { id: "y".repeat(160), action: "reload" },
                { id: "z".repeat(160), action: "click", target: "name" },
            ]),
        ],
    );
    const a = analyze(s);
    expect(a.issues).toEqual([]);
    const wrapper = requirePresent(requirePresent(a.cases[0]).steps[0]);
    expect(wrapper.step.observers).toHaveLength(1);
    expect(wrapper.step.extract).toHaveLength(1);
    expect(wrapper.responseAssertions).toHaveLength(1);
    expect(wrapper.children).toHaveLength(2);
    expect(requirePresent(requirePresent(wrapper.children)[0]).step.id.length).toBeLessThanOrEqual(160);
    expect(wrapper.sourcePath).toContain("/steps/0");
});
it("accepts five flow levels and rejects six", () => {
    const build = (depth: number) =>
        snapshot(
            [{ id: "call", action: "callFlow", versionId: id(3) }],
            Array.from({ length: depth }, (_, i) =>
                flow(
                    i + 3,
                    i === depth - 1
                        ? [{ id: "leaf", action: "reload" }]
                        : [{ id: "call", action: "callFlow", versionId: id(i + 4) }],
                ),
            ),
        );
    expect(validate(build(5))).toEqual([]);
    expect(codes(build(6))).toContain("FLOW_DEPTH_LIMIT");
});
it("bounds expanded steps at 500", () => {
    const leaves = Array.from({ length: 250 }, (_, i) => ({ id: "s" + i, action: "reload" }) as StepV1);
    expect(
        codes(
            snapshot(
                [
                    { id: "a", action: "callFlow", versionId: id(3) },
                    { id: "b", action: "callFlow", versionId: id(3) },
                ],
                [flow(3, leaves)],
            ),
        ),
    ).toContain("EXPANDED_STEP_LIMIT");
});
it("expands pinned templates and detects cycles", () => {
    const t = asset(4, "ASSERTION_TEMPLATE", {
        schemaVersion: "1.0",
        parameters: { code: "integer" },
        assertions: [{ ...business, expected: "{{data.code}}" }],
    });
    const call: AssertionV1 = {
        id: "tpl",
        type: "template",
        versionId: id(4),
        parameters: { code: 0 },
        severity: "BLOCK",
        expectedSource: "API",
    };
    const s = snapshot(
        [
            {
                id: "save",
                action: "reload",
                observers: [{ id: "save", method: "POST", path: "/" }],
                afterAssertions: [call],
            },
        ],
        [t],
    );
    expect(validate(s)).toEqual([]);
    const a = analyze(s);
    expect(
        requirePresent(requirePresent(requirePresent(a.cases[0]).steps[0]).responseAssertions[0]).parameters,
    ).toEqual([{ code: 0 }]);
    const cycle = asset(4, "ASSERTION_TEMPLATE", {
        schemaVersion: "1.0",
        assertions: [call],
        parameters: { code: "integer" },
    });
    expect(codes(snapshot([{ id: "save", action: "reload", afterAssertions: [call] }], [cycle]))).toContain(
        "TEMPLATE_CYCLE",
    );
});
it("requires business assertions, rejects WARN downgrade, and validates later persistence", () => {
    const steps: StepV1[] = [
        {
            id: "save",
            action: "click",
            target: "name",
            critical: true,
            observers: [{ id: "save", method: "POST", path: "/" }],
            afterAssertions: [business],
        },
        {
            id: "persist",
            action: "reload",
            afterAssertions: [
                {
                    id: "visible",
                    type: "ui",
                    target: "name",
                    operator: "textEquals",
                    expected: "A",
                    severity: "BLOCK",
                    expectedSource: "REQ",
                },
            ],
        },
    ];
    expect(
        validate(
            snapshot(steps, [], {
                kind: "WRITE",
                persistenceCheckpointStepId: "persist",
            }),
        ),
    ).toEqual([]);
    requirePresent(requirePresent(steps[0]).afterAssertions)[0] = { ...business, severity: "WARN" };
    expect(
        codes(
            snapshot(steps, [], {
                kind: "WRITE",
                persistenceCheckpointStepId: "persist",
            }),
        ),
    ).toContain("MISSING_BUSINESS_ASSERTION");
});
it("checks catalog scope cycles and binding uses", () => {
    const s = snapshot([{ id: "click", action: "click", target: "name" }]);
    s.assets[1] = asset(2, "ELEMENT_CATALOG", {
        schemaVersion: "1.0",
        elements: [
            {
                key: "name",
                scope: "name",
                locator: { by: "role", role: "button", name: "{{vars.missing}}" },
            },
        ],
    });
    expect(codes(rehash(s))).toEqual(expect.arrayContaining(["CATALOG_SCOPE_CYCLE", "VARIABLE_USED_BEFORE_DEFINED"]));
});
it("validates standalone environment origins and repeated roles without resolving credentials", () => {
    const s = snapshot();
    s.assets = [
        asset(8, "ENVIRONMENT", {
            schemaVersion: "1.0",
            baseURL: "https://one.test",
            apiBaseURL: "https://two.test",
            allowedOrigins: ["https://one.test"],
            locale: "en-US",
            timezone: "UTC",
            roles: [
                {
                    roleKey: "reader",
                    secretRef: "ref",
                    secretVersionId: id(90),
                    authAdapterVersionId: id(91),
                },
            ],
        }),
    ];
    s.entryCaseVersionIds = [];
    s.validationTarget = {
        resourceId: s.assets[0].resourceId,
        versionId: id(8),
        revision: 1,
    };
    expect(codes(rehash(s))).toContain("UNAUTHORIZED_ORIGIN");
});
it("validates standalone suite closure", () => {
    const s = snapshot();
    s.assets.push(asset(8, "SUITE", { schemaVersion: "1.0", cases: [{ versionId: id(1) }] }));
    s.validationTarget = {
        resourceId: requirePresent(s.assets[2]).resourceId,
        versionId: id(8),
        revision: 1,
    };
    expect(validate(rehash(s))).toEqual([]);
});
it("never interprets literal JSON Schema or dataset data as bindings", () => {
    const d = asset(3, "DATASET", {
        schemaVersion: "1.0",
        columns: { name: "string" },
        rows: [{ key: "a", values: { name: "{{evil()}}" } }],
    });
    expect(
        validate(
            snapshot(
                [
                    {
                        id: "fill",
                        action: "fill",
                        target: "name",
                        value: "{{data.name}}",
                    },
                ],
                [d],
                { datasetVersionId: id(3) },
            ),
        ),
    ).toEqual([]);
});
it("checks unsafe interpolation and missing pointers without prototype access", () => {
    expect(() => resolveBinding("{{evil()}}", { data: {}, vars: {} })).toThrow("UNSAFE_EXPRESSION");
    expect(resolvePointer([1], "/01")).toEqual({ present: false });
    expect(() => resolvePointer({}, "/~2")).toThrow("INVALID_POINTER");
    expect(resolveBinding("x{{data.n}}", { data: { n: 4 }, vars: {} })).toBe("x4");
    expect(() => resolveBinding("x{{data.n}}", { data: { n: [] }, vars: {} })).toThrow("BINDING_TYPE_MISMATCH");
});
it("rejects nested bindings beneath an optional fixture object", () =>
    expect(
        codes(
            snapshot(
                [
                    {
                        id: "fill",
                        action: "fill",
                        target: "name",
                        value: "{{vars.employee.name}}",
                    },
                ],
                [
                    fixture({
                        type: "object",
                        properties: {
                            employee: {
                                type: "object",
                                properties: { name: { type: "string" } },
                                required: ["name"],
                            },
                        },
                    }),
                ],
                { fixtureVersionId: id(3) },
            ),
        ),
    ).toContain("POSSIBLY_MISSING_VARIABLE"));
it("rejects type-changing selectOption and locator bindings", () => {
    const f = fixture({
        type: "object",
        properties: { n: { type: "integer" } },
        required: ["n"],
    });
    expect(
        codes(
            snapshot(
                [
                    {
                        id: "select",
                        action: "selectOption",
                        target: "name",
                        value: "{{vars.n}}",
                    },
                ],
                [f],
                { fixtureVersionId: id(3) },
            ),
        ),
    ).toContain("BINDING_TYPE_MISMATCH");
    const s = snapshot([{ id: "click", action: "click", target: "name" }], [f], {
        fixtureVersionId: id(3),
    });
    s.assets[1] = asset(2, "ELEMENT_CATALOG", {
        schemaVersion: "1.0",
        elements: [
            {
                key: "name",
                locator: { by: "role", role: "button", name: "{{vars.n}}" },
            },
        ],
    });
    expect(codes(rehash(s))).toContain("BINDING_TYPE_MISMATCH");
});
it("accepts persistence via a same-step read-only eventual query and maps checkpoint wire ID", () => {
    const s = snapshot(
        [
            {
                id: "save",
                action: "click",
                target: "name",
                critical: true,
                observers: [{ id: "save", method: "POST", path: "/" }],
                afterAssertions: [
                    business,
                    {
                        id: "persist",
                        type: "eventually",
                        query: { method: "GET", path: "/read" },
                        pointer: "/code",
                        operator: "equals",
                        expected: 0,
                        severity: "BLOCK",
                        expectedSource: "API",
                    },
                ],
            },
        ],
        [],
        { kind: "WRITE", persistenceCheckpointStepId: "save" },
    );
    const a = analyze(s);
    expect(a.issues).toEqual([]);
    expect(requirePresent(a.cases[0]).persistenceCheckpointStepId).toBe(
        requirePresent(requirePresent(a.cases[0]).steps[0]).step.id,
    );
});
it("checks critical writes inside a flow when ordering the persistence checkpoint", () => {
    const s = snapshot(
        [
            {
                id: "checkpoint",
                action: "reload",
                afterAssertions: [
                    {
                        id: "seen",
                        type: "ui",
                        target: "name",
                        operator: "textEquals",
                        expected: "A",
                        severity: "BLOCK",
                        expectedSource: "REQ",
                    },
                ],
            },
            { id: "later", action: "callFlow", versionId: id(3) },
        ],
        [
            flow(3, [
                {
                    id: "save",
                    action: "click",
                    target: "name",
                    critical: true,
                    observers: [{ id: "save", method: "POST", path: "/" }],
                    afterAssertions: [business],
                },
            ]),
        ],
        { kind: "WRITE", persistenceCheckpointStepId: "checkpoint" },
    );
    expect(codes(s)).toContain("MISSING_PERSISTENCE_CHECKPOINT");
});
it("accepts JSON Schema unions for unconstrained expected JSON but rejects ambiguous fill types", () => {
    const f = fixture({
        type: "object",
        properties: { value: { type: ["string", "null"] } },
        required: ["value"],
    });
    expect(
        validate(
            snapshot(
                [
                    {
                        id: "read",
                        action: "reload",
                        observers: [{ id: "save", method: "GET", path: "/" }],
                        afterAssertions: [{ ...business, expected: "{{vars.value}}" }],
                    },
                ],
                [f],
                { fixtureVersionId: id(3) },
            ),
        ),
    ).toEqual([]);
    expect(
        codes(
            snapshot(
                [
                    {
                        id: "fill",
                        action: "fill",
                        target: "name",
                        value: "{{vars.value}}",
                    },
                ],
                [f],
                { fixtureVersionId: id(3) },
            ),
        ),
    ).toContain("BINDING_TYPE_MISMATCH");
});
it("accepts the server SUITE validation selection and rejects empty or extraneous CASE roots", () => {
    const s = snapshot();
    s.assets.push(asset(8, "SUITE", { schemaVersion: "1.0", cases: [{ versionId: id(1) }] }));
    s.validationTarget = {
        resourceId: requirePresent(s.assets[2]).resourceId,
        versionId: id(8),
        revision: 1,
    };
    expect(validate(rehash(s))).toEqual([]);
    s.entryCaseVersionIds = [];
    expect(codes(rehash(s))).toContain("INVALID_VALIDATION_TARGET");
    s.entryCaseVersionIds = [id(1), id(50)];
    expect(codes(rehash(s))).toContain("INVALID_VALIDATION_TARGET");
});
it("bounds repeated template DAG expansion without throwing", () => {
    const leaf = asset(7, "ASSERTION_TEMPLATE", {
        schemaVersion: "1.0",
        assertions: [
            {
                id: "leaf",
                type: "ui",
                target: "name",
                operator: "visible",
                expected: true,
                severity: "BLOCK",
                expectedSource: "REQ",
            },
        ],
    });
    const templates = [leaf];
    for (let n = 6; n >= 4; n--)
        templates.push(
            asset(n, "ASSERTION_TEMPLATE", {
                schemaVersion: "1.0",
                assertions: Array.from({ length: 20 }, (_, i) => ({
                    id: "t" + i,
                    type: "template",
                    versionId: id(n + 1),
                    severity: "BLOCK",
                    expectedSource: "REQ",
                })),
            }),
        );
    const s = snapshot(
        [
            {
                id: "check",
                action: "reload",
                afterAssertions: [
                    {
                        id: "root",
                        type: "template",
                        versionId: id(4),
                        severity: "BLOCK",
                        expectedSource: "REQ",
                    },
                ],
            },
        ],
        templates,
    );
    expect(codes(s)).toContain("EXPANDED_ASSERTION_LIMIT");
});
it("separates response validation from extraction-dependent assertions in the typed plan", () => {
    const s = snapshot([
        {
            id: "read",
            action: "reload",
            observers: [{ id: "save", method: "GET", path: "/" }],
            extract: [
                {
                    source: "response:save",
                    pointer: "/id",
                    to: "id",
                    valueType: "string",
                    required: true,
                },
            ],
            afterAssertions: [
                business,
                {
                    id: "related",
                    type: "responseField",
                    source: "response:save",
                    pointer: "/relatedId",
                    operator: "equals",
                    expected: "{{vars.id}}",
                    severity: "BLOCK",
                    expectedSource: "REQ",
                },
            ],
        },
    ]);
    const step = requirePresent(requirePresent(analyze(s).cases[0]).steps[0]);
    expect(step.responseAssertions).toHaveLength(1);
    expect(step.after).toHaveLength(1);
    expect(requirePresent(step.after[0]).assertion.id).not.toBe(
        requirePresent(step.responseAssertions[0]).assertion.id,
    );
});
it("matches the server deduplicated CASE selection for suite variants", () => {
    const s = snapshot();
    s.assets.push(
        asset(8, "SUITE", {
            schemaVersion: "1.0",
            cases: [
                { versionId: id(1), browsers: ["chromium"] },
                { versionId: id(1), browsers: ["firefox"] },
            ],
        }),
    );
    s.validationTarget = {
        resourceId: requirePresent(s.assets[2]).resourceId,
        versionId: id(8),
        revision: 1,
    };
    expect(validate(rehash(s))).toEqual([]);
});
it("resolves local fixture schema references for type flow", () => {
    const f = fixture({
        type: "object",
        properties: { name: { $ref: "#/$defs/name" } },
        required: ["name"],
        $defs: { name: { type: "string" } },
    });
    expect(
        validate(
            snapshot(
                [
                    {
                        id: "fill",
                        action: "fill",
                        target: "name",
                        value: "{{vars.name}}",
                    },
                ],
                [f],
                { fixtureVersionId: id(3) },
            ),
        ),
    ).toEqual([]);
});
it("types nested dataset object bindings across every frozen row", () => {
    const d = asset(3, "DATASET", {
        schemaVersion: "1.0",
        columns: { employee: "object" },
        rows: [
            { key: "a", values: { employee: { name: "A" } } },
            { key: "b", values: { employee: { name: "B" } } },
        ],
    });
    expect(
        validate(
            snapshot(
                [
                    {
                        id: "fill",
                        action: "fill",
                        target: "name",
                        value: "{{data.employee.name}}",
                    },
                ],
                [d],
                { datasetVersionId: id(3) },
            ),
        ),
    ).toEqual([]);
});
it("preserves nested literal parameter types through a flow call", () => {
    const f = flow(
        3,
        [
            {
                id: "fill",
                action: "fill",
                target: "name",
                value: "{{data.employee.name}}",
            },
        ],
        { employee: "object" },
    );
    expect(
        validate(
            snapshot(
                [
                    {
                        id: "call",
                        action: "callFlow",
                        versionId: id(3),
                        parameters: { employee: { name: "A" } },
                    },
                ],
                [f],
            ),
        ),
    ).toEqual([]);
});
it(
    "validates nested template observer requirements in the concrete case rather than rejecting the standalone librar" +
        "y",
    () => {
        const leaf = asset(5, "ASSERTION_TEMPLATE", {
            schemaVersion: "1.0",
            assertions: [business],
        });
        const outer = asset(4, "ASSERTION_TEMPLATE", {
            schemaVersion: "1.0",
            assertions: [
                {
                    id: "inner",
                    type: "template",
                    versionId: id(5),
                    severity: "BLOCK",
                    expectedSource: "API",
                },
            ],
        });
        const s = snapshot(
            [
                {
                    id: "read",
                    action: "reload",
                    observers: [{ id: "save", method: "GET", path: "/" }],
                    afterAssertions: [
                        {
                            id: "outer",
                            type: "template",
                            versionId: id(4),
                            severity: "BLOCK",
                            expectedSource: "API",
                        },
                    ],
                },
            ],
            [outer, leaf],
        );
        expect(validate(s)).toEqual([]);
    },
);
it("accepts exactly500 retained steps and reports the501st including call boundaries", () => {
    const make = (count: number) =>
        snapshot(
            [{ id: "call", action: "callFlow", versionId: id(3) }],
            [
                flow(
                    3,
                    Array.from({ length: count }, (_, i) => ({
                        id: "s" + i,
                        action: "reload",
                    })),
                ),
            ],
        );
    expect(validate(make(499))).toEqual([]);
    const issue = validate(make(500)).find((i) => i.code === "EXPANDED_STEP_LIMIT");
    expect(issue?.message).toContain("501");
});
it("accepts a declared empty fixture output object when no output variable is used", () =>
    expect(
        validate(
            snapshot(undefined, [fixture({ type: "object", additionalProperties: false })], {
                fixtureVersionId: id(3),
            }),
        ),
    ).toEqual([]));
it("rejects standalone flow use before a local extraction while allowing declared caller context requirements", () => {
    const s = snapshot();
    s.assets = [
        flow(3, [
            { id: "fill", action: "fill", target: "name", value: "{{vars.local}}" },
            {
                id: "read",
                action: "reload",
                observers: [{ id: "save", method: "GET", path: "/" }],
                extract: [
                    {
                        source: "response:save",
                        pointer: "/id",
                        to: "local",
                        valueType: "string",
                        required: true,
                    },
                ],
            },
        ]),
    ];
    s.entryCaseVersionIds = [];
    s.validationTarget = {
        resourceId: s.assets[0].resourceId,
        versionId: id(3),
        revision: 1,
    };
    expect(codes(rehash(s))).toContain("VARIABLE_USED_BEFORE_DEFINED");
});

function suiteRoot(s: AssetSnapshotV1, variants: { versionId: string; datasetVersionId?: string }[]): AssetSnapshotV1 {
    const root = asset(80, "SUITE", { schemaVersion: "1.0", cases: variants });
    s.assets.push(root);
    s.validationTarget = {
        resourceId: root.resourceId,
        versionId: root.versionId,
        revision: 1,
    };
    return rehash(s);
}
const namedDataset = (n: number, type: string, values: unknown[]) =>
    asset(n, "DATASET", {
        schemaVersion: "1.0",
        columns: { name: type },
        rows: values.map((name, i) => ({ key: "row" + i, values: { name } })),
    });
const fillName: StepV1 = {
    id: "fill",
    action: "fill",
    target: "name",
    value: "{{data.name}}",
};
it("I1 rejects an incompatible suite dataset override even when the CASE default is valid", () => {
    const s = suiteRoot(
        snapshot([fillName], [namedDataset(3, "string", ["A"]), namedDataset(4, "integer", [42])], {
            datasetVersionId: id(3),
        }),
        [{ versionId: id(1), datasetVersionId: id(4) }],
    );
    expect(codes(s)).toContain("BINDING_TYPE_MISMATCH");
});
it("I1 validates every effective dataset variant, independently of variant ordering", () => {
    for (const datasetIds of [
        [3, 4],
        [4, 3],
    ]) {
        const s = suiteRoot(
            snapshot([fillName], [namedDataset(3, "string", ["A"]), namedDataset(4, "integer", [42])], {
                datasetVersionId: id(3),
            }),
            datasetIds.map((n) => ({ versionId: id(1), datasetVersionId: id(n) })),
        );
        expect(codes(s)).toContain("BINDING_TYPE_MISMATCH");
    }
});
it("I1 accepts suite-only datasets without weakening standalone CASE binding checks", () => {
    const s = snapshot([fillName], [namedDataset(3, "string", ["A"])]);
    expect(codes(s)).toContain("UNKNOWN_DATA_BINDING");
    const suite = suiteRoot(s, [{ versionId: id(1), datasetVersionId: id(3) }]);
    expect(validate(suite)).toEqual([]);
    expect(analyze(suite).cases).toHaveLength(1);
    const standalone = structuredClone(suite);
    standalone.validationTarget = {
        resourceId: standalone.assets[0].resourceId,
        versionId: id(1),
        revision: 1,
    };
    expect(codes(rehash(standalone))).toContain("UNKNOWN_DATA_BINDING");
});
it("I1 checks nested override properties and missing values across every row", () => {
    const nested: StepV1 = { ...fillName, value: "{{data.name.first}}" };
    const good = namedDataset(3, "object", [{ first: "A" }]);
    for (const [rows, error] of [
        [[{ first: 42 }], "BINDING_TYPE_MISMATCH"],
        [[{ first: "A" }, {}], "POSSIBLY_MISSING_VARIABLE"],
    ] as const) {
        const override = namedDataset(4, "object", [...rows]);
        expect(
            codes(
                suiteRoot(snapshot([nested], [good, override], { datasetVersionId: id(3) }), [
                    { versionId: id(1), datasetVersionId: id(4) },
                ]),
            ),
        ).toContain(error);
    }
});
it("I1 applies suite datasets to catalog, flow parameter and template parameter requirements", () => {
    const data = [namedDataset(3, "string", ["A"]), namedDataset(4, "integer", [42])];
    const variants = [{ versionId: id(1), datasetVersionId: id(4) }];
    const locator = snapshot([{ id: "click", action: "click", target: "name" }], data, {
        datasetVersionId: id(3),
    });
    locator.assets[1] = asset(2, "ELEMENT_CATALOG", {
        schemaVersion: "1.0",
        elements: [
            {
                key: "name",
                locator: { by: "role", role: "button", name: "{{data.name}}" },
            },
        ],
    });
    expect(codes(suiteRoot(locator, variants))).toContain("BINDING_TYPE_MISMATCH");
    const f = flow(5, [{ id: "fill", action: "fill", target: "name", value: "{{data.input}}" }], {
        input: "string",
    });
    expect(
        codes(
            suiteRoot(
                snapshot(
                    [
                        {
                            id: "call",
                            action: "callFlow",
                            versionId: id(5),
                            parameters: { input: "{{data.name}}" },
                        },
                    ],
                    [...data, f],
                    { datasetVersionId: id(3) },
                ),
                variants,
            ),
        ),
    ).toContain("BINDING_TYPE_MISMATCH");
    const template = asset(6, "ASSERTION_TEMPLATE", {
        schemaVersion: "1.0",
        parameters: { input: "string" },
        assertions: [
            {
                id: "text",
                type: "ui",
                target: "name",
                operator: "textEquals",
                expected: "{{data.input}}",
                severity: "BLOCK",
                expectedSource: "REQ",
            },
        ],
    });
    expect(
        codes(
            suiteRoot(
                snapshot(
                    [
                        {
                            id: "check",
                            action: "reload",
                            afterAssertions: [
                                {
                                    id: "template",
                                    type: "template",
                                    versionId: id(6),
                                    parameters: { input: "{{data.name}}" },
                                    severity: "BLOCK",
                                    expectedSource: "REQ",
                                },
                            ],
                        },
                    ],
                    [...data, template],
                    { datasetVersionId: id(3) },
                ),
                variants,
            ),
        ),
    ).toContain("BINDING_TYPE_MISMATCH");
});

it.each(["recordKey", "roleName", "ancestor", "text", "label", "placeholder"] as const)(
    "I2 schedules a UI assertion after extraction when its %s depends on the new value",
    (kind) => {
        const observed: StepV1 = {
            id: "read",
            action: "reload",
            observers: [{ id: "read", method: "GET", path: "/" }],
            extract: [
                {
                    source: "response:read",
                    pointer: "/id",
                    to: "id",
                    valueType: "string",
                    required: true,
                },
            ],
            afterAssertions: [
                {
                    id: "status",
                    type: "httpStatus",
                    source: "response:read",
                    operator: "equals",
                    expected: 200,
                    severity: "BLOCK",
                    expectedSource: "API",
                },
                {
                    id: "schema",
                    type: "responseSchema",
                    source: "response:read",
                    operator: "matchesSchema",
                    expected: { type: "object", description: "{{vars.id}}" },
                    severity: "BLOCK",
                    expectedSource: "API",
                },
                {
                    id: "visible",
                    type: "ui",
                    target: "name",
                    operator: "visible",
                    expected: true,
                    severity: "BLOCK",
                    expectedSource: "REQ",
                },
            ],
        };
        const s = snapshot([observed]);
        s.assets[1] = asset(2, "ELEMENT_CATALOG", {
            schemaVersion: "1.0",
            elements:
                kind === "ancestor"
                    ? [
                          {
                              key: "row",
                              locator: { by: "veriqId", value: "row" },
                              recordKey: "{{vars.id}}",
                          },
                          {
                              key: "name",
                              scope: "row",
                              locator: { by: "veriqId", value: "name" },
                          },
                      ]
                    : [
                          {
                              key: "name",
                              locator:
                                  kind === "roleName"
                                      ? { by: "role", role: "button", name: "{{vars.id}}" }
                                      : ["text", "label", "placeholder"].includes(kind)
                                        ? { by: kind, value: "{{vars.id}}" }
                                        : { by: "veriqId", value: "name" },
                              ...(kind === "recordKey" ? { recordKey: "{{vars.id}}" } : {}),
                          },
                      ],
        });
        const result = analyze(rehash(s));
        expect(result.issues).toEqual([]);
        expect(
            requirePresent(requirePresent(result.cases[0]).steps[0]).responseAssertions.map((a) => a.assertion.type),
        ).toEqual(["httpStatus", "responseSchema"]);
        expect(requirePresent(requirePresent(result.cases[0]).steps[0]).after.map((a) => a.assertion.type)).toEqual([
            "ui",
        ]);
    },
);
it("I2 includes template parameter scopes in a locator extraction dependency", () => {
    const template = asset(6, "ASSERTION_TEMPLATE", {
        schemaVersion: "1.0",
        parameters: { row: "string" },
        assertions: [
            {
                id: "visible",
                type: "ui",
                target: "name",
                operator: "visible",
                expected: true,
                severity: "BLOCK",
                expectedSource: "REQ",
            },
        ],
    });
    const s = snapshot(
        [
            {
                id: "read",
                action: "reload",
                observers: [{ id: "read", method: "GET", path: "/" }],
                extract: [
                    {
                        source: "response:read",
                        pointer: "/id",
                        to: "id",
                        valueType: "string",
                        required: true,
                    },
                ],
                afterAssertions: [
                    {
                        id: "use",
                        type: "template",
                        versionId: id(6),
                        parameters: { row: "{{vars.id}}" },
                        severity: "BLOCK",
                        expectedSource: "REQ",
                    },
                ],
            },
        ],
        [template],
    );
    s.assets[1] = asset(2, "ELEMENT_CATALOG", {
        schemaVersion: "1.0",
        elements: [
            {
                key: "name",
                recordKey: "{{data.row}}",
                locator: { by: "veriqId", value: "name" },
            },
        ],
    });
    const result = analyze(rehash(s));
    expect(result.issues).toEqual([]);
    expect(requirePresent(requirePresent(result.cases[0]).steps[0]).responseAssertions).toEqual([]);
    expect(requirePresent(requirePresent(result.cases[0]).steps[0]).after).toHaveLength(1);
});
it.each([
    ["integer", 42],
    ["object", { a: 1 }],
    ["array", [1]],
] as const)("I4 rejects a full-placeholder %s HTTP header", (type, value) => {
    const s = snapshot(
        [
            {
                id: "request",
                action: "apiRequest",
                method: "GET",
                path: "/",
                headers: { "X-Test": "{{data.name}}" },
            },
        ],
        [namedDataset(3, type, [value])],
        { datasetVersionId: id(3) },
    );
    expect(codes(s)).toContain("BINDING_TYPE_MISMATCH");
});
it.each([
    ["integer", 42],
    ["boolean", true],
    ["string", "text"],
] as const)("I4 accepts embedded %s HTTP header interpolation", (type, value) => {
    const s = snapshot(
        [
            {
                id: "request",
                action: "apiRequest",
                method: "GET",
                path: "/",
                headers: { "X-Test": "prefix-{{data.name}}" },
            },
        ],
        [namedDataset(3, type, [value])],
        { datasetVersionId: id(3) },
    );
    expect(validate(s)).toEqual([]);
});
it("I4 enforces string headers inside a pinned flow", () => {
    const f = flow(
        3,
        [
            {
                id: "request",
                action: "apiRequest",
                method: "GET",
                path: "/",
                headers: { "X-Test": "{{data.value}}" },
            },
        ],
        { value: "integer" },
    );
    expect(
        codes(
            snapshot(
                [
                    {
                        id: "call",
                        action: "callFlow",
                        versionId: id(3),
                        parameters: { value: 42 },
                    },
                ],
                [f],
            ),
        ),
    ).toContain("BINDING_TYPE_MISMATCH");
});
it("I4 leaves business JSON fields named headers as JSON rather than treating them as HTTP headers", () => {
    const s = snapshot(
        [
            {
                id: "request",
                action: "apiRequest",
                method: "POST",
                path: "/",
                body: { headers: { value: "{{data.name}}" } },
            },
        ],
        [namedDataset(3, "integer", [42])],
        { datasetVersionId: id(3) },
    );
    expect(validate(s)).toEqual([]);
});
it("locks named dataset versions for each CASE binding", () => {
    const table = asset(3, "DATASET", {
        schemaVersion: "1.0",
        columns: { label: "string" },
        rows: [{ key: "one", values: { label: "one" } }],
    });
    const make = (alias: string, field: string, op = "field") =>
        snapshot(
            [
                {
                    id: "read",
                    action: "apiRequest",
                    method: "GET",
                    path: "/{{data.label}}",
                    observers: [
                        {
                            id: "answer",
                            method: "GET",
                            path: "/one",
                            window: { mode: "UNTIL_ACTION_SETTLED", quietMs: 0 },
                        },
                    ],
                    afterAssertions: [
                        {
                            id: "match",
                            type: "responseField",
                            source: "response:answer",
                            pointer: "",
                            operator: "equals",
                            severity: "BLOCK",
                            expectedSource: "catalog",
                            datasetExpected:
                                op === "path"
                                    ? { op, alias, key: "one" }
                                    : { op: "field", alias, key: "{{data.label}}", field },
                        },
                    ],
                },
            ],
            [table],
            { datasetVersionId: id(3), datasetBindings: { names: id(3) } },
        );
    expect(validate(make("names", "label"))).toEqual([]);
    expect(codes(make("missing", "label"))).toContain("UNKNOWN_DATASET_ALIAS");
    expect(codes(make("names", "unknown"))).toContain("UNKNOWN_DATASET_FIELD");
    expect(codes(make("names", "label", "path"))).toContain("DATASET_TREE_REQUIRED");
});
it("checks query parameters and result types when expanding templates in the CASE scope", () => {
    const library = asset(4, "ASSERTION_TEMPLATE", {
        schemaVersion: "1.0",
        parameters: { lookup: "string" },
        assertions: [
            {
                id: "visible",
                type: "ui",
                operator: "visible",
                target: "name",
                severity: "BLOCK",
                expectedSource: "policy",
                datasetExpected: { op: "field", alias: "reference", key: "{{data.lookup}}", field: "name" },
            },
        ],
    });
    const steps: StepV1[] = [
        {
            id: "read",
            action: "reload",
            afterAssertions: [
                {
                    id: "call",
                    type: "template",
                    versionId: id(4),
                    parameters: { lookup: "one" },
                    severity: "BLOCK",
                    expectedSource: "policy",
                },
            ],
        },
    ];
    expect(codes(snapshot(steps, [library]))).toContain("UNKNOWN_DATASET_ALIAS");
    expect(
        codes(snapshot(steps, [library, namedDataset(3, "string", ["a"])], { datasetBindings: { reference: id(3) } })),
    ).toContain("DATASET_EXPECTED_TYPE");
});
it("rejects a nonstatic source as the execution matrix", () => {
    const source = snapshot(
        undefined,
        [asset(3, "DATASET", { schemaVersion: "2.0", shape: "TABLE", fields: {}, source: { kind: "HTTP", rows: [] } })],
        { datasetVersionId: id(3) },
    );
    expect(validate(source).length).toBeGreaterThan(0);
});

/**
 * Template arguments take values from the lexical scope at expansion time. A field's actual value comes
 * directly from the measured value only when the same step, observation source, and pointer all match.
 */
it("requires an independent expected field through nested and shadowed template parameters", () => {
    const call = (version: number, expected: string): AssertionV1 => ({
        id: "call",
        type: "template",
        versionId: id(version),
        parameters: { expected },
        expectedSource: "API",
        severity: "BLOCK",
    });
    const leaf = asset(4, "ASSERTION_TEMPLATE", {
        schemaVersion: "1.0",
        parameters: { expected: "string" },
        assertions: [{ ...business, expected: "{{data.expected}}" }],
    });
    const observation: StepV1 = {
        id: "read",
        action: "reload",
        observers: [
            { id: "save", method: "GET", path: "/" },
            { id: "other", method: "GET", path: "/two" },
        ],
        extract: [{ source: "response:save", pointer: "/code", to: "observed", required: true, valueType: "string" }],
    };
    const field = { ...business, expected: "{{vars.observed}}" } as const;
    const error = { code: "SELF_REFERENTIAL_EXPECTED" };
    const direct = analyze(snapshot([{ ...observation, afterAssertions: [field] }])).issues;
    expect(direct).toEqual([
        expect.objectContaining({ ...error, path: "/assets/0/document/steps/0/afterAssertions/0/expected" }),
    ]);
    for (const [outer, inner, rejected] of [
        ["{{vars.observed}}", "{{data.expected}}", true],
        ["independent", "{{vars.observed}}", true],
        ["{{vars.observed}}", "independent", false],
    ] as const) {
        const middle = asset(3, "ASSERTION_TEMPLATE", {
            schemaVersion: "1.0",
            parameters: { expected: "string" },
            assertions: [call(4, inner)],
        });
        const checked = analyze(snapshot([{ ...observation, afterAssertions: [call(3, outer)] }], [middle, leaf]));
        expect(checked.issues).toEqual(rejected ? [expect.objectContaining(error)] : []);
    }
    const membership = asset(5, "ASSERTION_TEMPLATE", {
        schemaVersion: "1.0",
        parameters: { input: "object" },
        assertions: [{ ...field, operator: "in", expected: ["fixed", "{{data.input.code}}"] }],
    });
    const checkCandidate = (code: string) =>
        analyze(
            snapshot(
                [
                    {
                        ...observation,
                        afterAssertions: [
                            {
                                id: "member",
                                type: "template",
                                versionId: id(5),
                                parameters: { input: { code } },
                                expectedSource: "policy",
                                severity: "BLOCK",
                            },
                        ],
                    },
                ],
                [membership],
            ),
        ).issues;
    expect(checkCandidate("{{vars.observed}}")).toEqual([
        expect.objectContaining({
            ...error,
            path: "/assets/0/document/steps/0/afterAssertions/0/template/0/expected/1",
        }),
    ]);
    expect(checkCandidate("fixed")).toEqual([]);
    const unknownChild = snapshot([
        {
            ...observation,
            extract: [{ source: "response:save", pointer: "", to: "object", valueType: "object", required: true }],
            afterAssertions: [{ ...field, expected: "{{vars.object.code}}" }],
        },
    ]);
    expect(codes(unknownChild)).toContain("VARIABLE_USED_BEFORE_DEFINED");
    const independent = snapshot([
        {
            ...observation,
            afterAssertions: [
                { ...field, id: "pointer", pointer: "/another" },
                { ...field, id: "source", source: "response:other" },
                { ...field, id: "request", type: "requestField", source: "request:save" },
                { ...field, id: "literal", expected: "observed" },
                { ...field, id: "nested", operator: "in", expected: [{ code: "{{vars.observed}}" }] },
            ],
        },
        { ...observation, id: "again", extract: [], afterAssertions: [field] },
    ]);
    expect(validate(independent)).toEqual([]);
});

/**
 * An observed row key can select an expected field in an independent dataset. After compilation the query
 * still runs after extraction, and dataset content keeps its original type.
 */
it("allows a same-observation key to select an independent expected dataset field", () => {
    const { expected: _literal, ...assertion } = business;
    const table = namedDataset(3, "string", ["expected"]);
    const checked = analyze(
        snapshot(
            [
                {
                    id: "read",
                    action: "reload",
                    observers: [{ id: "save", method: "GET", path: "/" }],
                    extract: [
                        {
                            source: "response:save",
                            pointer: "/code",
                            to: "observed",
                            valueType: "string",
                            required: true,
                        },
                    ],
                    afterAssertions: [
                        {
                            ...assertion,
                            datasetExpected: {
                                op: "field",
                                key: "{{vars.observed}}",
                                alias: "codes",
                                field: "name",
                            },
                        },
                    ],
                },
            ],
            [table],
            { datasetBindings: { codes: id(3) } },
        ),
    );
    expect(checked.issues).toEqual([]);
    expect(requirePresent(requirePresent(checked.cases[0]).steps[0]).after).toHaveLength(1);
});

it("expands case lifecycle with distinct paths and a shared step budget", () => {
    const doc = snapshot([{ id: "main", action: "goto", path: "/" }], [], {
        lifecycle: {
            prepare: [{ id: "before", action: "goto", path: "/prepared" }],
            cleanup: [{ on: "SUCCESS", steps: [{ id: "after", action: "goto", path: "/cleaned" }] }],
        },
    });
    const analyzed = analyze(doc);
    expect(analyzed.issues).toEqual([]);
    const plan = requirePresent(analyzed.cases[0]);
    expect(plan.prepare?.[0]?.sourcePath).toMatch(/\/lifecycle\/prepare\/0$/);
    expect(plan.cleanup?.[0]?.steps[0]?.sourcePath).toMatch(/\/lifecycle\/cleanup\/0\/steps\/0$/);
    const limited = snapshot(
        Array.from({ length: 500 }, (_, i) => ({ id: "main" + i, action: "goto", path: "/" })),
        [],
        { lifecycle: { prepare: [{ id: "before", action: "goto", path: "/" }] } },
    );
    expect(analyze(limited).issues.map((issue) => issue.code)).toContain("EXPANDED_STEP_LIMIT");
});

it.each(["veriqNamespace", "veriqToken"])("reserves %s at every declaration site", (name) => {
    expect(codes(snapshot(undefined, [], { initialVariables: { [name]: "string" } }))).toContain("DUPLICATE_VARIABLE");
    expect(
        codes(
            snapshot(undefined, [fixture({ type: "object", properties: { [name]: { type: "string" } } })], {
                fixtureVersionId: id(3),
            }),
        ),
    ).toContain("DUPLICATE_VARIABLE");
    const read: StepV1 = {
        id: "read",
        action: "reload",
        observers: [{ id: "value", method: "GET", path: "/" }],
        extract: [{ source: "response:value", pointer: "/key", to: name, required: true, valueType: "string" }],
    };
    expect(codes(snapshot([read]))).toContain("DUPLICATE_VARIABLE");
    expect(codes(snapshot(undefined, [flow(3, [read])]))).toContain("DUPLICATE_VARIABLE");
});

it("tracks only earlier extracts used by a cleanup step, including scoped targets", () => {
    const doc = snapshot(
        [
            {
                id: "read",
                action: "reload",
                observers: [{ id: "value", method: "GET", path: "/" }],
                extract: [
                    { source: "response:value", pointer: "/key", to: "rowKey", required: false, valueType: "string" },
                ],
            },
        ],
        [],
        {
            lifecycle: {
                cleanup: [
                    {
                        on: "FAILURE",
                        steps: [
                            { id: "select", action: "click", target: "target" },
                            { id: "check", action: "reload" },
                        ],
                    },
                ],
            },
        },
    );
    doc.assets[1] = asset(2, "ELEMENT_CATALOG", {
        schemaVersion: "1.0",
        elements: [
            {
                key: "row",
                locator: { by: "role", role: "row", name: "{{vars.veriqToken}}" },
                recordKey: "{{vars.rowKey}}",
            },
            { key: "target", scope: "row", locator: { by: "text", value: "{{vars.veriqNamespace}}" } },
        ],
    });
    const result = analyze(rehash(doc));
    expect(result.issues).toEqual([]);
    expect(result.cases[0]?.cleanup?.[0]?.steps.map((s) => s.requiredVariables)).toEqual([["rowKey"], undefined]);
});
