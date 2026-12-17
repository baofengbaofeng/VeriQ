import { requirePresent } from "@veriq/contracts/required";
import { createHash } from "node:crypto";
import ts from "typescript";
import { expect, it } from "vitest";
import { canonicalBytes, validateSchema, type ExecutionSnapshotV1 } from "@veriq/contracts";
import {
    compileAssets,
    analyze,
    compileFiles,
    verifyFiles,
    assembleExecution,
    type EngineDistribution,
} from "../src/index.js";
import { snapshot, asset, catalog, rehash, hash, id } from "./helpers.js";
const bytes = (s: string) => new TextEncoder().encode(s);
// This byte integrity case uses fixed bytes to simulate a dependency archive and construct the lock digest,
// verifying that assembly checks archive bytes, the manifest, and the closure.
function distribution(): EngineDistribution {
    const archive = bytes("isolated dependency byte fixture");
    const integrity = "sha512-" + createHash("sha512").update(archive).digest("base64");
    return {
        engineVersion: "0.1.0",
        runnerSdkVersion: "0.1.0",
        dependencies: [{ name: "@veriq/runner-sdk", version: "0.1.0", integrity }],
        files: { "vendor/sdk.tgz": archive },
        packageJson: bytes(
            JSON.stringify({
                name: "veriq-generated",
                version: "0.1.0",
                private: true,
                type: "module",
                dependencies: { "@veriq/runner-sdk": "file:vendor/sdk.tgz" },
            }),
        ),
        packageLock: bytes(
            JSON.stringify({
                name: "veriq-generated",
                version: "0.1.0",
                lockfileVersion: 3,
                packages: {
                    "": {
                        name: "veriq-generated",
                        version: "0.1.0",
                        dependencies: { "@veriq/runner-sdk": "file:vendor/sdk.tgz" },
                    },
                    "node_modules/@veriq/runner-sdk": {
                        version: "0.1.0",
                        resolved: "file:vendor/sdk.tgz",
                        integrity,
                    },
                },
            }),
        ),
    };
}
function execution(): ExecutionSnapshotV1 {
    return {
        schemaVersion: "1.0",
        workspaceId: id(99),
        runId: id(21),
        caseExecutionId: id(22),
        caseVersionId: id(1),
        assetSourceHash: snapshot().sourceHash,
        environmentVersionId: id(23),
        environment: {
            schemaVersion: "1.0",
            baseURL: "https://example.test",
            apiBaseURL: "https://example.test",
            allowedOrigins: ["https://example.test"],
            locale: "en-US",
            timezone: "UTC",
            roles: [
                {
                    roleKey: "reader",
                    authAdapterVersionId: id(24),
                    secretRef: "business",
                    secretVersionId: id(25),
                },
            ],
        },
        roleKey: "reader",
        browser: "chromium",
        variables: {},
        secretVersions: [{ secretRef: "business", versionId: id(25) }],
        authAdapters: [
            {
                workspaceId: id(99),
                versionId: id(24),
                configuration: {
                    kind: "HTTP_BEARER",
                    identityPath: "/me",
                    identityPointer: "/id",
                },
                contentHash: hash(
                    canonicalBytes({
                        kind: "HTTP_BEARER",
                        identityPath: "/me",
                        identityPointer: "/id",
                    }),
                ),
            },
        ],
        namespace: "run-21",
        attemptNo: 1,
    };
}
it("fails closed without actual distribution inputs", () =>
    expect(() => compileAssets(snapshot())).toThrow("ENGINE_DISTRIBUTION_REQUIRED"));
it("emits deterministic exact bytes and strict wire descriptor", () => {
    const first = compileFiles(snapshot(), distribution());
    const second = compileFiles(snapshot(), distribution());
    expect(second).toEqual(first);
    expect(validateSchema("CompiledAssetBundle", first.bundle)).toEqual([]);
    expect(first.bundle.entrypoints).toEqual([{ caseVersionId: id(1), path: `cases/${id(1)}.test.ts` }]);
    for (const file of first.bundle.files) {
        expect(hash(requirePresent(first.files[file.path]))).toBe(file.sha256);
        expect(requirePresent(first.files[file.path]).byteLength).toBe(file.sizeBytes);
    }
    expect(compileAssets(snapshot(), distribution())).toEqual(first.bundle);
    const decoded = new TextDecoder().decode(first.files[requirePresent(first.bundle.entrypoints[0]).path]);
    const result = ts.transpileModule(decoded, {
        compilerOptions: {
            module: ts.ModuleKind.NodeNext,
            target: ts.ScriptTarget.ES2023,
        },
        reportDiagnostics: true,
    });
    expect(result.diagnostics).toEqual([]);
});
it("retains source context as a verified file for cold assembly", () => {
    const result = compileFiles(snapshot(), distribution());
    const cold = JSON.parse(JSON.stringify(result.bundle));
    const assembled = assembleExecution(cold, execution(), result.files);
    expect(assembled.entrypoint).toBe(`cases/${id(1)}.test.ts`);
    expect(assembled.snapshot).toEqual(execution());
});
it("rejects file tampering before execution assembly", () => {
    const result = compileFiles(snapshot(), distribution());
    result.files["source/asset-snapshot.json"] = bytes("{}");
    expect(() => assembleExecution(result.bundle, execution(), result.files)).toThrow("FILE_HASH_MISMATCH");
});
it("rejects unknown selected case and workspace mismatch", () => {
    const r = compileFiles(snapshot(), distribution());
    expect(() => assembleExecution(r.bundle, { ...execution(), caseVersionId: id(55) }, r.files)).toThrow(
        "UNKNOWN_SELECTED_CASE",
    );
    expect(() => assembleExecution(r.bundle, { ...execution(), workspaceId: id(55) }, r.files)).toThrow(
        "WORKSPACE_MISMATCH",
    );
});
it("rejects duplicate entry mapping and missing entry files", () => {
    const r = compileFiles(snapshot(), distribution());
    expect(() =>
        assembleExecution(
            {
                ...r.bundle,
                entrypoints: [...r.bundle.entrypoints, ...r.bundle.entrypoints],
            },
            execution(),
            r.files,
        ),
    ).toThrow("DUPLICATE_ENTRYPOINT");
    const bad = structuredClone(r.bundle);
    requirePresent(bad.entrypoints[0]).path = "missing.ts";
    expect(() => assembleExecution(bad, execution(), r.files)).toThrow("MISSING_ENTRYPOINT_FILE");
});
it("emits a real nonexecuting validation library for initial catalog", () => {
    const s = snapshot();
    s.assets = [catalog()];
    s.entryCaseVersionIds = [];
    s.validationTarget = {
        resourceId: s.assets[0].resourceId,
        versionId: id(2),
        revision: 1,
    };
    const r = compileFiles(rehash(s), distribution());
    expect(r.bundle.validationOnly).toBe(true);
    expect(r.bundle.entrypoints).toEqual([]);
    expect(requirePresent(r.files["validation.ts"]).byteLength).toBeGreaterThan(0);
    expect(() => assembleExecution(r.bundle, execution(), r.files)).toThrow("VALIDATION_ONLY");
});
it("rejects altered dependency bytes and engine mismatch", () => {
    const d = distribution();
    d.files["vendor/sdk.tgz"] = bytes("tampered");
    expect(() => compileFiles(snapshot(), d)).toThrow("DEPENDENCY_INTEGRITY_MISMATCH");
    expect(() => compileFiles(snapshot(), { ...distribution(), engineVersion: "2.0.0" })).toThrow(
        "ENGINE_VERSION_MISMATCH",
    );
});
it("rejects file paths escaping the distribution and generated namespaces", () => {
    const d = distribution();
    d.files["../sdk.tgz"] = bytes("bad");
    expect(() => compileFiles(snapshot(), d)).toThrow("INVALID_DISTRIBUTION_PATH");
});
it("detects missing distribution files and inconsistent lock inventory", () => {
    const d = distribution();
    d.files = {};
    expect(() => compileFiles(snapshot(), d)).toThrow("MISSING_DEPENDENCY_FILE");
    const e = distribution();
    e.dependencies = [];
    expect(() => compileFiles(snapshot(), e)).toThrow("LOCK_DEPENDENCY_MISMATCH");
});
it("rejects wrong SDK version and package hooks", () => {
    expect(() => compileFiles(snapshot(), { ...distribution(), runnerSdkVersion: "0.2.0" })).toThrow(
        "SDK_VERSION_MISMATCH",
    );
    const d = distribution();
    const pkg = JSON.parse(new TextDecoder().decode(d.packageJson));
    pkg.scripts = { postinstall: "echo unsafe" };
    d.packageJson = bytes(JSON.stringify(pkg));
    expect(() => compileFiles(snapshot(), d)).toThrow("INVALID_ENGINE_PACKAGE");
});
it("rejects source mismatch and requires files on descriptor-only assembly", () => {
    const r = compileFiles(snapshot(), distribution());
    expect(() => assembleExecution(r.bundle, { ...execution(), assetSourceHash: "f".repeat(64) }, r.files)).toThrow(
        "SOURCE_HASH_MISMATCH",
    );
    expect(() => assembleExecution(r.bundle, execution())).toThrow("BUNDLE_FILES_REQUIRED");
});
it("rejects unknown environment roles and mismatched secret references", () => {
    const r = compileFiles(snapshot(), distribution());
    const e = execution();
    e.environment.roles[0].roleKey = "other";
    expect(() => assembleExecution(r.bundle, e, r.files)).toThrow("UNKNOWN_ROLE");
    expect(() => assembleExecution(r.bundle, { ...execution(), secretVersions: [] }, r.files)).toThrow(
        "SECRET_VERSION_MISMATCH",
    );
});
it("retains source bytes across removal of CASE validation metadata", () => {
    const s = snapshot();
    s.validationTarget = {
        resourceId: s.assets[0].resourceId,
        versionId: id(1),
        revision: 7,
    };
    expect(compileFiles(s, distribution())).toEqual(compileFiles(snapshot(), distribution()));
});
it("does not mutate input and emitted bytes are independent copies", () => {
    const s = snapshot();
    const d = distribution();
    const before = structuredClone(s);
    const r = compileFiles(s, d);
    requirePresent(r.files["vendor/sdk.tgz"])[0] = 0;
    expect(s).toEqual(before);
    expect(requirePresent(d.files["vendor/sdk.tgz"])[0]).not.toBe(0);
});
it("emits a canonical-schema-valid source sidecar for every asset kind", () => {
    const documents = [
        [
            "ELEMENT_CATALOG",
            {
                schemaVersion: "1.0",
                elements: [{ key: "button", locator: { by: "veriqId", value: "button" } }],
            },
        ],
        [
            "ASSERTION_TEMPLATE",
            {
                schemaVersion: "1.0",
                assertions: [
                    {
                        id: "ui",
                        type: "ui",
                        target: "button",
                        operator: "visible",
                        expected: true,
                        severity: "BLOCK",
                        expectedSource: "REQ",
                    },
                ],
            },
        ],
        ["FLOW", { schemaVersion: "1.0", steps: [{ id: "reload", action: "reload" }] }],
        [
            "DATASET",
            {
                schemaVersion: "1.0",
                columns: { name: "string" },
                rows: [{ key: "a", values: { name: "A" } }],
            },
        ],
        [
            "FIXTURE",
            {
                schemaVersion: "1.0",
                prepare: { method: "POST", path: "/" },
                query: { method: "GET", path: "/" },
                cleanup: { method: "DELETE", path: "/" },
                inputSchema: { type: "object" },
                outputSchema: { type: "object" },
                ttlSeconds: 3600,
            },
        ],
        ["ENVIRONMENT", execution().environment],
    ] as const;
    for (const [kind, document] of documents) {
        const s = snapshot();
        s.assets = [asset(8, kind, document)];
        s.entryCaseVersionIds = [];
        s.validationTarget = {
            resourceId: s.assets[0].resourceId,
            versionId: id(8),
            revision: 3,
        };
        if (kind === "ENVIRONMENT") s.authAdapters = requirePresent(execution().authAdapters);
        const result = compileFiles(rehash(s), distribution());
        const context = JSON.parse(new TextDecoder().decode(result.files["source/asset-snapshot.json"]));
        expect(validateSchema("AssetSnapshotV1", context), kind).toEqual([]);
    }
    for (const kind of ["CASE", "SUITE"]) {
        const s = snapshot();
        if (kind === "SUITE") {
            s.assets.push(
                asset(8, "SUITE", {
                    schemaVersion: "1.0",
                    cases: [{ versionId: id(1) }],
                }),
            );
            s.validationTarget = {
                resourceId: requirePresent(s.assets[2]).resourceId,
                versionId: id(8),
                revision: 2,
            };
        }
        const r = compileFiles(rehash(s), distribution());
        expect(
            validateSchema(
                "AssetSnapshotV1",
                JSON.parse(new TextDecoder().decode(r.files["source/asset-snapshot.json"])),
            ),
        ).toEqual([]);
        const e = execution();
        e.assetSourceHash = s.sourceHash;
        expect(assembleExecution(r.bundle, e, r.files).entrypoint).toBe(requirePresent(r.bundle.entrypoints[0]).path);
    }
});
it("rejects ambiguous matching suite roots after removal of validation metadata", () => {
    const s = snapshot();
    s.assets.push(
        asset(8, "SUITE", { schemaVersion: "1.0", cases: [{ versionId: id(1) }] }),
        asset(9, "SUITE", { schemaVersion: "1.0", cases: [{ versionId: id(1) }] }),
    );
    expect(() => compileFiles(rehash(s), distribution())).toThrow("AMBIGUOUS_SUITE_ROOT");
});
it("rejects a lockfile whose transitive dependencies are missing", () => {
    const d = distribution();
    const lock = JSON.parse(new TextDecoder().decode(d.packageLock));
    lock.packages["node_modules/@veriq/runner-sdk"].dependencies = {
        missing: "1.0.0",
    };
    d.packageLock = bytes(JSON.stringify(lock));
    expect(() => compileFiles(snapshot(), d)).toThrow("INCOMPLETE_DEPENDENCY_CLOSURE");
});
it("rechecks descriptor SDK/inventory against retained package bytes", () => {
    const r = compileFiles(snapshot(), distribution());
    expect(() => assembleExecution({ ...r.bundle, runnerSdkVersion: "0.2.0" }, execution(), r.files)).toThrow(
        "SDK_VERSION_MISMATCH",
    );
});
it("rejects unauthorized execution origins and duplicate secret bindings", () => {
    const r = compileFiles(snapshot(), distribution());
    const e = execution();
    e.environment.apiBaseURL = "https://other.test";
    expect(() => assembleExecution(r.bundle, e, r.files)).toThrow("UNAUTHORIZED_ORIGIN");
    const other = execution();
    other.secretVersions.push({ ...requirePresent(other.secretVersions[0]) });
    expect(() => assembleExecution(r.bundle, other, r.files)).toThrow("DUPLICATE_SECRET_REFERENCE");
});
it("checks the selected frozen data row and permits a suite role/browser variant", () => {
    const s = snapshot(
        undefined,
        [
            asset(3, "DATASET", {
                schemaVersion: "1.0",
                columns: { name: "string" },
                rows: [{ key: "a", values: { name: "A" } }],
            }),
        ],
        { datasetVersionId: id(3) },
    );
    const r = compileFiles(s, distribution());
    const e = execution();
    e.assetSourceHash = s.sourceHash;
    expect(() => assembleExecution(r.bundle, e, r.files)).toThrow("DATA_ROW_MISMATCH");
    e.dataRow = { key: "a", values: { name: "A" } };
    expect(assembleExecution(r.bundle, e, r.files).snapshot.dataRow).toEqual(e.dataRow);
    s.assets.push(
        asset(8, "SUITE", {
            schemaVersion: "1.0",
            cases: [{ versionId: id(1), roleKeys: ["editor"], browsers: ["firefox"] }],
        }),
    );
    s.validationTarget = {
        resourceId: requirePresent(s.assets[3]).resourceId,
        versionId: id(8),
        revision: 1,
    };
    rehash(s);
    const suite = compileFiles(s, distribution());
    e.assetSourceHash = s.sourceHash;
    e.roleKey = "editor";
    e.environment.roles[0].roleKey = "editor";
    e.browser = "firefox";
    expect(assembleExecution(suite.bundle, e, suite.files).snapshot.roleKey).toBe("editor");
});
it("shares one source context module across multiple case entrypoints", () => {
    const s = snapshot();
    const second = structuredClone(s.assets[0]);
    second.resourceId = id(110);
    second.versionId = id(10);
    s.assets.push(second);
    s.entryCaseVersionIds.push(id(10));
    const r = compileFiles(rehash(s), distribution());
    expect(r.files["source/context.ts"]).toBeDefined();
    for (const entry of r.bundle.entrypoints) {
        const syntax = ts.createSourceFile(
            entry.path,
            new TextDecoder().decode(r.files[entry.path]),
            ts.ScriptTarget.ES2023,
            true,
        );
        const imports = syntax.statements
            .filter(ts.isImportDeclaration)
            .map((n) => (n.moduleSpecifier as ts.StringLiteral).text);
        expect(imports).toContain("../source/context.js");
    }
    expect(r.bundle.files.filter((f) => f.path === "source/context.ts")).toHaveLength(1);
});
it("rejects a case-to-file mapping swapped between valid manifested files", () => {
    const s = snapshot();
    const second = structuredClone(s.assets[0]);
    second.resourceId = id(110);
    second.versionId = id(10);
    s.assets.push(second);
    s.entryCaseVersionIds.push(id(10));
    const r = compileFiles(rehash(s), distribution());
    [requirePresent(r.bundle.entrypoints[0]).path, requirePresent(r.bundle.entrypoints[1]).path] = [
        requirePresent(r.bundle.entrypoints[1]).path,
        requirePresent(r.bundle.entrypoints[0]).path,
    ];
    const e = execution();
    e.assetSourceHash = s.sourceHash;
    expect(() => verifyFiles(r.bundle, r.files)).toThrow("ENTRYPOINT_MAPPING_MISMATCH");
    expect(() => assembleExecution(r.bundle, e, r.files)).toThrow("ENTRYPOINT_MAPPING_MISMATCH");
});
it("rejects portable filename collisions while compiling", () => {
    const d = distribution();
    d.files["vendor/SDK.tgz"] = requirePresent(d.files["vendor/sdk.tgz"]).slice();
    const integrity = requirePresent(d.dependencies[0]).integrity;
    d.dependencies.push({ name: "helper", version: "0.1.0", integrity });
    const lock = JSON.parse(new TextDecoder().decode(d.packageLock));
    lock.packages["node_modules/helper"] = {
        version: "0.1.0",
        resolved: "file:vendor/SDK.tgz",
        integrity,
    };
    lock.packages["node_modules/@veriq/runner-sdk"].dependencies = {
        helper: "0.1.0",
    };
    d.packageLock = bytes(JSON.stringify(lock));
    expect(() => compileFiles(snapshot(), d)).toThrow("DUPLICATE_FILE_PATH");
});

it("I1 compiles one CASE entrypoint for multiple suite-only data contexts and cold-assembles each", () => {
    const data = (n: number, name: string) =>
        asset(n, "DATASET", {
            schemaVersion: "1.0",
            columns: { name: "string" },
            rows: [{ key: "a", values: { name } }],
        });
    const s = snapshot(
        [{ id: "fill", action: "fill", target: "name", value: "{{data.name}}" }],
        [
            data(3, "A"),
            data(4, "B"),
            asset(8, "SUITE", {
                schemaVersion: "1.0",
                cases: [
                    { versionId: id(1), datasetVersionId: id(3) },
                    { versionId: id(1), datasetVersionId: id(4) },
                ],
            }),
        ],
    );
    s.validationTarget = {
        resourceId: requirePresent(s.assets[4]).resourceId,
        versionId: id(8),
        revision: 1,
    };
    rehash(s);
    const r = compileFiles(s, distribution());
    expect(r.bundle.entrypoints).toHaveLength(1);
    for (const name of ["A", "B"]) {
        const e = execution();
        e.assetSourceHash = s.sourceHash;
        e.dataRow = { key: "a", values: { name } };
        expect(assembleExecution(r.bundle, e, r.files).snapshot.dataRow).toEqual(e.dataRow);
    }
});
it("I3 accepts both no-row and exact-row alternatives of matching suite variants", () => {
    const dataset = asset(3, "DATASET", {
        schemaVersion: "1.0",
        columns: { name: "string" },
        rows: [{ key: "a", values: { name: "A" } }],
    });
    const s = snapshot(undefined, [
        dataset,
        asset(8, "SUITE", {
            schemaVersion: "1.0",
            cases: [{ versionId: id(1) }, { versionId: id(1), datasetVersionId: id(3) }],
        }),
    ]);
    s.validationTarget = {
        resourceId: requirePresent(s.assets[3]).resourceId,
        versionId: id(8),
        revision: 1,
    };
    rehash(s);
    const r = compileFiles(s, distribution());
    const e = execution();
    e.assetSourceHash = s.sourceHash;
    expect(assembleExecution(r.bundle, e, r.files).snapshot.dataRow).toBeUndefined();
    e.dataRow = { key: "a", values: { name: "A" } };
    expect(assembleExecution(r.bundle, e, r.files).snapshot.dataRow).toEqual(e.dataRow);
    e.dataRow = { key: "a", values: { name: "WRONG" } };
    expect(() => assembleExecution(r.bundle, e, r.files)).toThrow("DATA_ROW_MISMATCH");
});

it.each([
    { secondValue: "B", scenario: "distinct row contents" },
    { secondValue: "A", scenario: "identical row contents" },
])("binds a frozen suite ordinal to its dataset with $scenario", ({ secondValue }) => {
    // Both entries share the same case and execution axis; the first inherits the case default version and the
    // second overrides it, so versions cannot be swapped even when row values are identical.
    const rowA = { key: "shared", values: { name: "A" } };
    const rowB = { key: "shared", values: { name: secondValue } };
    const columns = { name: "string" };
    const datasetA = asset(3, "DATASET", { schemaVersion: "1.0", columns, rows: [rowA] });
    const datasetB = asset(4, "DATASET", { schemaVersion: "1.0", columns, rows: [rowB] });
    const suite = asset(8, "SUITE", {
        schemaVersion: "1.0",
        cases: [
            { versionId: id(1), roleKeys: ["reader"], browsers: ["chromium"] },
            { versionId: id(1), roleKeys: ["reader"], browsers: ["chromium"], datasetVersionId: id(4) },
        ],
    });
    const source = snapshot(undefined, [datasetA, datasetB, suite], { datasetVersionId: id(3) });
    source.validationTarget = { resourceId: suite.resourceId, versionId: suite.versionId, revision: 1 };
    rehash(source);
    const { bundle, files } = compileFiles(source, distribution());
    const frozen = { ...execution(), assetSourceHash: source.sourceHash };

    expect(
        assembleExecution(bundle, { ...frozen, suiteEntryIndex: 0, datasetVersionId: id(3), dataRow: rowA }, files),
    ).toMatchObject({ snapshot: { datasetVersionId: id(3), dataRow: rowA } });
    expect(
        assembleExecution(bundle, { ...frozen, suiteEntryIndex: 1, datasetVersionId: id(4), dataRow: rowB }, files),
    ).toMatchObject({ snapshot: { datasetVersionId: id(4), dataRow: rowB } });
    expect(() =>
        assembleExecution(bundle, { ...frozen, suiteEntryIndex: 0, datasetVersionId: id(4), dataRow: rowB }, files),
    ).toThrow("DATA_ROW_MISMATCH");
});

it("keeps a historical CASE ordinal while requiring its default dataset", () => {
    const row = { key: "shared", values: { name: "A" } };
    const dataset = asset(3, "DATASET", { schemaVersion: "1.0", columns: { name: "string" }, rows: [row] });
    const source = snapshot(undefined, [dataset], { datasetVersionId: dataset.versionId });
    const { bundle, files } = compileFiles(source, distribution());
    // Historical multi-case runs record each execution with the original list ordinal, but each case is compiled
    // separately, so a single-case source can still correspond to a non-zero ordinal.
    const frozen = {
        ...execution(),
        assetSourceHash: source.sourceHash,
        datasetVersionId: dataset.versionId,
        dataRow: row,
    };
    const indexed = { ...frozen, suiteEntryIndex: 3 };
    expect(assembleExecution(bundle, indexed, files).snapshot).toEqual(indexed);
    for (const historical of [indexed, frozen]) {
        expect(() => assembleExecution(bundle, { ...historical, datasetVersionId: id(4) }, files)).toThrow(
            "DATA_ROW_MISMATCH",
        );
    }
});

it("I3 keeps role, browser and data matching coupled to a complete variant", () => {
    const dataset = asset(3, "DATASET", {
        schemaVersion: "1.0",
        columns: { name: "string" },
        rows: [{ key: "a", values: { name: "A" } }],
    });
    const s = snapshot(undefined, [
        dataset,
        asset(8, "SUITE", {
            schemaVersion: "1.0",
            cases: [
                { versionId: id(1), roleKeys: ["reader"], browsers: ["chromium"] },
                {
                    versionId: id(1),
                    roleKeys: ["editor"],
                    browsers: ["firefox"],
                    datasetVersionId: id(3),
                },
            ],
        }),
    ]);
    s.validationTarget = {
        resourceId: requirePresent(s.assets[3]).resourceId,
        versionId: id(8),
        revision: 1,
    };
    rehash(s);
    const r = compileFiles(s, distribution());
    const e = execution();
    e.assetSourceHash = s.sourceHash;
    e.environment.roles.push({ ...e.environment.roles[0], roleKey: "editor" });
    expect(assembleExecution(r.bundle, e, r.files).snapshot.roleKey).toBe("reader");
    e.dataRow = { key: "a", values: { name: "A" } };
    expect(() => assembleExecution(r.bundle, e, r.files)).toThrow("UNEXPECTED_DATA_ROW");
    e.roleKey = "editor";
    expect(() => assembleExecution(r.bundle, e, r.files)).toThrow("ROLE_MISMATCH");
    e.browser = "firefox";
    expect(assembleExecution(r.bundle, e, r.files).snapshot.roleKey).toBe("editor");
    e.suiteEntryIndex = 1;
    expect(assembleExecution(r.bundle, e, r.files).snapshot.roleKey).toBe("editor");
    e.suiteEntryIndex = 0;
    expect(() => assembleExecution(r.bundle, e, r.files)).toThrow("ROLE_MISMATCH");
    e.suiteEntryIndex = 1;
    delete e.dataRow;
    expect(() => assembleExecution(r.bundle, e, r.files)).toThrow("DATA_ROW_MISMATCH");
});
it("I1 compilation rejects a well-formed override dataset that violates the CASE action type", () => {
    const s = snapshot(
        [{ id: "fill", action: "fill", target: "name", value: "{{data.name}}" }],
        [
            asset(3, "DATASET", {
                schemaVersion: "1.0",
                columns: { name: "string" },
                rows: [{ key: "a", values: { name: "A" } }],
            }),
            asset(4, "DATASET", {
                schemaVersion: "1.0",
                columns: { name: "integer" },
                rows: [{ key: "a", values: { name: 42 } }],
            }),
            asset(8, "SUITE", {
                schemaVersion: "1.0",
                cases: [{ versionId: id(1), datasetVersionId: id(4) }],
            }),
        ],
        { datasetVersionId: id(3) },
    );
    s.validationTarget = {
        resourceId: requirePresent(s.assets[4]).resourceId,
        versionId: id(8),
        revision: 1,
    };
    rehash(s);
    expect(() => compileFiles(s, distribution())).toThrow("BINDING_TYPE_MISMATCH");
});
it("I2 emits the locator-dependent assertion in the post-extraction plan", () => {
    const s = snapshot([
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
                    id: "visible",
                    type: "ui",
                    target: "name",
                    operator: "visible",
                    expected: true,
                    severity: "BLOCK",
                    expectedSource: "REQ",
                },
            ],
        },
    ]);
    s.assets[1] = asset(2, "ELEMENT_CATALOG", {
        schemaVersion: "1.0",
        elements: [
            {
                key: "name",
                recordKey: "{{vars.id}}",
                locator: { by: "veriqId", value: "name" },
            },
        ],
    });
    const r = compileFiles(rehash(s), distribution());
    const file = ts.createSourceFile(
        "case.test.ts",
        new TextDecoder().decode(r.files[requirePresent(r.bundle.entrypoints[0]).path]),
        ts.ScriptTarget.ES2023,
        true,
    );
    const registration = requirePresent(file.statements.find(ts.isExpressionStatement)).expression as ts.CallExpression;
    const jsonCall = registration.arguments[0] as ts.CallExpression;
    const plan = JSON.parse((jsonCall.arguments[0] as ts.StringLiteral).text);
    expect(plan.steps[0].responseAssertions).toEqual([]);
    expect(plan.steps[0].after[0].assertion.type).toBe("ui");
});
it("requires exact frozen adapter configuration and assigned secrets", () => {
    const r = compileFiles(snapshot(), distribution());
    const e = execution();
    e.authAdapters = [];
    expect(() => assembleExecution(r.bundle, e, r.files)).toThrow("AUTH_ADAPTER_REQUIRED");
    const config = {
        kind: "HTTP_BEARER" as const,
        identityPath: "/me",
        identityPointer: "/id",
    };
    e.authAdapters = [
        {
            workspaceId: e.workspaceId,
            versionId: id(24),
            configuration: config,
            contentHash: hash(
                new TextEncoder().encode('{"identityPath":"/me","identityPointer":"/id","kind":"HTTP_BEARER"}'),
            ),
        },
    ];
    expect(assembleExecution(r.bundle, e, r.files).snapshot.authAdapters).toEqual(e.authAdapters);
    requirePresent(e.authAdapters[0]).configuration.identityPath = "/other";
    expect(() => assembleExecution(r.bundle, e, r.files)).toThrow("AUTH_ADAPTER_HASH_MISMATCH");
});
it("cold assembly validates declared initial values and complete fixture schemas", () => {
    const fixture = asset(3, "FIXTURE", {
        schemaVersion: "1.0",
        prepare: { method: "POST", path: "/prepare" },
        query: { method: "GET", path: "/query" },
        cleanup: { method: "POST", path: "/cleanup" },
        inputSchema: {
            type: "object",
            $defs: { label: { type: "string", minLength: 2 } },
            properties: {
                name: { $ref: "#/$defs/label" },
                attempt: { const: "run-21" },
                suffix: { const: "21" },
                constant: { type: "integer" },
            },
            required: ["name", "constant"],
            if: { properties: { name: { const: "Ada" } } },
            // biome-ignore lint/suspicious/noThenProperty: then is a JSON Schema keyword, not a Promise thenable
            then: { properties: { constant: { const: 1 } } },
            else: { properties: { constant: { const: 2 } } },
        },
        outputSchema: {
            type: "object",
            properties: { code: { type: "string" } },
            required: ["code"],
        },
        ttlSeconds: 60,
    });
    const s = snapshot(undefined, [fixture], {
        fixtureVersionId: id(3),
        initialVariables: { private: "string" },
        fixtureInput: {
            name: "{{vars.private}}",
            constant: 1,
            attempt: "{{vars.veriqNamespace}}",
            suffix: "{{vars.veriqToken}}",
        },
    });
    const r = compileFiles(s, distribution()),
        e = execution();
    e.assetSourceHash = s.sourceHash;
    e.environment.fixtureBaseURL = e.environment.apiBaseURL;
    e.environment.fixtureIdentity = {
        authAdapterVersionId: e.environment.roles[0].authAdapterVersionId,
        secretRef: "fixture",
        secretVersionId: id(26),
    };
    e.secretVersions.push({ secretRef: "fixture", versionId: id(26) });
    expect(() => assembleExecution(r.bundle, e, r.files)).toThrow("INITIAL_VARIABLES_INVALID");
    e.variables = { private: 42 };
    expect(() => assembleExecution(r.bundle, e, r.files)).toThrow("INITIAL_VARIABLES_INVALID");
    e.variables = { private: "A" };
    expect(() => assembleExecution(r.bundle, e, r.files)).toThrow("FIXTURE_INPUT_INVALID");
    e.variables = { private: "Grace" };
    expect(() => assembleExecution(r.bundle, e, r.files)).toThrow("FIXTURE_INPUT_INVALID");
    e.variables = { private: "Ada", legacy: 123 };
    expect(assembleExecution(r.bundle, e, r.files).snapshot.variables).toEqual(e.variables);
});

it("emits hash-listed expected plan from the same expanded compiler analysis", () => {
    const result = compileFiles(snapshot(), distribution());
    const metadata = requirePresent(result.files["metadata/expected-plans.json"]);
    expect(metadata).toBeDefined();
    const plans = JSON.parse(new TextDecoder().decode(metadata));
    expect(plans.cases[0].caseVersionId).toBe(id(1));
    expect(plans.cases[0].steps.length).toBeGreaterThan(0);
    expect(plans.cases[0].steps[0].id).toBeTruthy();
    expect(result.bundle.files.find((f) => f.path === "metadata/expected-plans.json")?.sha256).toBe(hash(metadata));
});

it("marks deferred request-count assertions FINALIZE in expected execution metadata", () => {
    const source = snapshot([
        {
            id: "read",
            action: "reload",
            observers: [{ id: "network", method: "GET", path: "/" }],
            afterAssertions: [
                {
                    id: "count",
                    type: "requestCount",
                    source: "request:network",
                    operator: "equals",
                    expected: 1,
                    severity: "BLOCK",
                    expectedSource: "REQ",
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
        },
    ]);
    const compiled = requirePresent(requirePresent(analyze(source).cases[0]).steps[0]);
    const count = requirePresent(compiled.responseAssertions.find((a) => a.assertion.type === "requestCount"));
    const visible = requirePresent(compiled.responseAssertions.find((a) => a.assertion.type === "ui"));
    const result = compileFiles(source, distribution());
    const plans = JSON.parse(new TextDecoder().decode(requirePresent(result.files["metadata/expected-plans.json"])));
    expect(plans.cases[0].steps[0].assertions).toContainEqual({
        id: count.assertion.id,
        severity: "BLOCK",
        stage: "FINALIZE",
    });
    expect(plans.cases[0].steps[0].assertions).toContainEqual({
        id: visible.assertion.id,
        severity: "BLOCK",
        stage: "RESPONSE",
    });
    expect(validateSchema("ExpectedPlansV1", plans)).toEqual([]);
});

it("derives retry write potential from compiled source rather than a claimed runtime flag", () => {
    for (const method of ["GET", "POST"] as const) {
        const result = compileFiles(
            snapshot([{ id: "request", action: "apiRequest", method, path: "/record" }]),
            distribution(),
        );
        const plan = JSON.parse(new TextDecoder().decode(requirePresent(result.files["metadata/expected-plans.json"])))
            .cases[0];
        expect(plan.hasPotentialWrites).toBe(method === "POST");
    }
});

it("emits descriptor-pinned human report labels from the actual expanded analysis", () => {
    const source = snapshot([
        {
            id: "open",
            action: "goto",
            path: "/",
            afterAssertions: [
                {
                    id: "visible",
                    type: "ui",
                    target: "name",
                    operator: "textContains",
                    expected: "Visible",
                    severity: "BLOCK",
                    expectedSource: "REQ-visible",
                },
            ],
        },
    ]);
    const output = compileFiles(source, distribution());
    const bytes = output.files["metadata/report-display.json"];
    expect(bytes, "human report metadata must be emitted by the real compiler").toBeDefined();
    const display = JSON.parse(new TextDecoder().decode(requirePresent(bytes)));
    expect(display.cases[0].title).toBe("Read");
    expect(display.cases[0].steps[0]).toMatchObject({ sourceId: "open", action: "goto" });
    expect(display.cases[0].steps[0].assertions[0]).toMatchObject({
        sourceId: "visible",
        type: "ui",
        operator: "textContains",
        expectedSource: "REQ-visible",
    });
    expect(output.bundle.files.find((f) => f.path === "metadata/report-display.json")?.sha256).toBe(
        hash(requirePresent(bytes)),
    );
    expect(validateSchema("ReportDisplayV1", display)).toEqual([]);
});

it("shared verification binds CASE entrypoints to their canonical files before assembly", () => {
    const compiled = compileFiles(snapshot(), distribution());
    expect(() => verifyFiles(compiled.bundle, compiled.files)).not.toThrow();
    const redirected = structuredClone(compiled.bundle);
    requirePresent(redirected.entrypoints[0]).path = "package.json";
    expect(() => verifyFiles(redirected, compiled.files)).toThrow("ENTRYPOINT_MAPPING_MISMATCH");
    expect(() => verifyFiles({ ...compiled.bundle, validationOnly: true }, compiled.files)).toThrow(
        "INVALID_CompiledAssetBundle",
    );
});
it("shared verification preserves the canonical validation-only library", () => {
    const source = snapshot();
    source.assets = [catalog()];
    source.entryCaseVersionIds = [];
    source.validationTarget = {
        resourceId: source.assets[0].resourceId,
        versionId: id(2),
        revision: 1,
    };
    const compiled = compileFiles(rehash(source), distribution());
    expect(() => verifyFiles(compiled.bundle, compiled.files)).not.toThrow();
    const withoutMode = structuredClone(compiled.bundle);
    delete withoutMode.validationOnly;
    expect(() => verifyFiles(withoutMode, compiled.files)).toThrow("INVALID_CompiledAssetBundle");
    const relocated = structuredClone(compiled.bundle);
    requirePresent(relocated.files.find((f) => f.path === "validation.ts")).path = "other.ts";
    const files: Record<string, Uint8Array> = {
        ...compiled.files,
        "other.ts": requirePresent(compiled.files["validation.ts"]),
    };
    delete files["validation.ts"];
    expect(() => verifyFiles(relocated, files)).toThrow("MISSING_VALIDATION_FILE");
});

/**
 * Cold assembly verifies the projection of a new tree row into an old execution snapshot, accepting correct
 * field values and rejecting arbitrary tampering even when the row key still matches the original asset.
 */
it("checks a frozen tree matrix row using the existing execution row identity", () => {
    const s = snapshot(
        undefined,
        [
            asset(3, "DATASET", {
                schemaVersion: "2.0",
                shape: "TREE",
                fields: { code: { type: "string", required: true, nullable: false } },
                source: {
                    kind: "STATIC",
                    rows: [{ key: "root", values: { code: "01" }, parentKey: null, order: 0 }],
                },
            }),
        ],
        { datasetVersionId: id(3) },
    );
    const result = compileFiles(s, distribution());
    const e = { ...execution(), assetSourceHash: s.sourceHash, dataRow: { key: "root", values: { code: "01" } } };
    expect(assembleExecution(result.bundle, e, result.files).snapshot.dataRow).toEqual(e.dataRow);
    e.dataRow.values.code = "1";
    expect(() => assembleExecution(result.bundle, e, result.files)).toThrow("DATA_ROW_MISMATCH");
});
it("requires execution alias versions to match the CASE closure", () => {
    const s = snapshot(
        undefined,
        [
            asset(3, "DATASET", {
                schemaVersion: "2.0",
                shape: "TABLE",
                fields: {},
                source: { kind: "STATIC", rows: [] },
            }),
        ],
        { datasetBindings: { reference: id(3) } },
    );
    const output = compileFiles(s, distribution());
    const frozen = { ...execution(), assetSourceHash: s.sourceHash, datasetBindings: { reference: id(3) } };
    expect(assembleExecution(output.bundle, frozen, output.files).snapshot.datasetBindings).toEqual(
        frozen.datasetBindings,
    );
    expect(() => assembleExecution(output.bundle, { ...frozen, datasetBindings: {} }, output.files)).toThrow(
        "DATASET_BINDINGS_MISMATCH",
    );
});

it("connected snapshot never writes dataset marker in case and validation artifacts", async () => {
    const { mkdtemp, mkdir, readFile, rm, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { dirname, join } = await import("node:path");
    const marker = "SYNTHETIC-PRIVATE-正文";
    const data = asset(3, "DATASET", {
        schemaVersion: "1.0",
        columns: { sample: "string" },
        rows: Array.from({ length: 120 }, (_, i) => ({ key: "row" + i, values: { sample: marker.repeat(30) } })),
    });
    const base = snapshot(undefined, [data], { datasetVersionId: id(3) });
    const only = rehash({
        ...base,
        entryCaseVersionIds: [],
        assets: [data],
        validationTarget: { resourceId: data.resourceId, versionId: data.versionId, revision: 1 },
    });
    expect(canonicalBytes(data.document).length).toBeGreaterThan(65536);
    for (const input of [base, only]) {
        const output = compileFiles(input, distribution(), { connected: true });
        const root = await mkdtemp(join(tmpdir(), "vq-connected-"));
        try {
            for (const [path, content] of Object.entries(output.files)) {
                const file = join(root, path);
                await mkdir(dirname(file), { recursive: true });
                await writeFile(file, content);
                expect((await readFile(file)).includes(Buffer.from(marker)), path).toBe(false);
            }
            const retained = JSON.parse(
                Buffer.from(requirePresent(output.files["source/asset-snapshot.json"])).toString(),
            );
            expect(retained.schemaVersion).toBe("2.0");
            expect(retained.sourceHash).toBe(input.sourceHash);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    }
});

it("requires authorization for both login and callback origins during assembly", () => {
    const output = compileFiles(snapshot(), distribution());
    const frozen = execution();
    const configuration = {
        kind: "BROWSER_SSO",
        entryPath: "/entry",
        identityPath: "/me",
        identityPointer: "/id",
        idpOrigin: "https://login.test",
        idpLoginPath: "/login",
        idpSubmitPath: "/submit",
        callbackOrigin: "https://bridge.test",
        callbackPath: "/return",
        landingPath: "/home",
        usernameLabel: "Name",
        passwordLabel: "Password",
        submitName: "Continue",
    } as const;
    const adapter = requirePresent(frozen.authAdapters?.[0]);
    adapter.configuration = configuration;
    adapter.contentHash = hash(canonicalBytes(configuration));
    const assemble = () => assembleExecution(output.bundle, frozen, output.files);
    expect(assemble).toThrow("UNAUTHORIZED_ORIGIN");
    frozen.environment.allowedOrigins.push(configuration.idpOrigin);
    expect(assemble).toThrow("UNAUTHORIZED_ORIGIN");
    frozen.environment.allowedOrigins.push(configuration.callbackOrigin);
    expect(assemble().snapshot.authAdapters).toEqual(frozen.authAdapters);
});
