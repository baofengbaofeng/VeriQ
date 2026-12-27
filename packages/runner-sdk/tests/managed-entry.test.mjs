import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { canonicalBytes } from "@veriq/contracts";
import { analyze } from "../../compiler/src/index.js";
import { hash, id, rehash, snapshot } from "../../compiler/tests/helpers.js";
import { fixture } from "./helpers.js";
import { ProtectedStrings } from "../src/redaction.mjs";

it("rejects an unbound managed case before touching a page or reading a credential", () => {
    const program = `
        import { run } from "./src/managed.mjs";
        import assert from "node:assert/strict";
        const trap = new Proxy({}, {get() { throw Error("unexpected side effect") }});
        await assert.rejects(run(trap, {source:{},plan:{}}, {context:{},secret:trap}), /INVALID_MANAGED_CASE/);
        process.stdout.write("rejected");
    `;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", program], {
        encoding: "utf8",
        timeout: 15000,
    });
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout).toBe("rejected");
}, 25_000);

// Execute the contract guard in this isolated test worker as well. V8
// coverage cannot attribute the loader branches of the real child above.
it("checks artifact binding before dereferencing managed execution inputs", async () => {
    const { run } = await import("../src/managed.mjs");
    const forbidden = new Proxy(
        {},
        {
            get() {
                throw Error("an invalid artifact must not open the execution context");
            },
        },
    );
    await expect(
        run(
            forbidden,
            { source: {}, plan: {} },
            {
                context: { identity: "fixture" },
                secret: forbidden,
            },
        ),
    ).rejects.toThrow("INVALID_MANAGED_CASE");
});

it("reorders overlapping secrets and rejects collisions in untrusted object keys", () => {
    const filter = new ProtectedStrings();
    filter.add("");
    filter.add("short");
    expect(filter.redact("short")).toBe("[REDACTED]");
    const longer = "short/中文";
    filter.add(longer);
    for (const value of [longer, encodeURIComponent(longer), Buffer.from(longer).toString("base64")]) {
        expect(filter.redact(value)).toBe("[REDACTED]");
        expect(filter.sensitiveKeys({ [value]: "fixed" })).toBe(true);
    }
    expect(filter.sensitiveKeys({ short: "value" }, new Set(["short"]))).toBe(false);
    expect(filter.sensitiveKeys({ short: "value", other: "value" })).toBe(true);
});

// Exercise the same source digest, compiler plan and pinned identity that the managed
// worker passes to run(). Every credential and business value belongs to the loopback fixture.
const identity = "local-reader";
const token = "synthetic-managed-bearer";
const inputValue = "private-field-marker";
const expected = "private-reply-marker";

function managedInput(environment) {
    const source = snapshot([
        { id: "privateOpen", action: "goto", path: "/" },
        { id: "privateFill", action: "fill", target: "name", value: inputValue },
        {
            id: "privateSubmit",
            action: "click",
            target: "save",
            observers: [
                {
                    id: "submitted",
                    method: "POST",
                    path: "/save",
                    window: { mode: "UNTIL_ACTION_SETTLED", quietMs: 10 },
                },
            ],
            afterAssertions: [
                {
                    id: "privateCheck",
                    type: "responseField",
                    source: "response:submitted",
                    pointer: "/receipt",
                    operator: "equals",
                    expected,
                    expectedSource: "private-policy-marker",
                    severity: "BLOCK",
                },
            ],
        },
    ]);
    const target = source.assets.find((asset) => asset.kind === "CASE");
    source.validationTarget = { resourceId: target.resourceId, versionId: target.versionId, revision: 1 };
    const catalog = source.assets.find((asset) => asset.kind === "ELEMENT_CATALOG");
    catalog.document.elements.push({ key: "save", locator: { by: "veriqId", value: "save" } });
    const analysis = analyze(rehash(source));
    expect(analysis.issues).toEqual([]);
    const configuration = { kind: "HTTP_BEARER", identityPath: "/me", identityPointer: "/id" };
    const role = {
        roleKey: "reader",
        authAdapterVersionId: id(13),
        secretRef: "business",
        secretVersionId: id(14),
        allowedIdentityIds: [identity],
    };
    const execution = {
        schemaVersion: "1.0",
        workspaceId: source.workspaceId,
        runId: id(10),
        caseExecutionId: id(11),
        caseVersionId: target.versionId,
        assetSourceHash: source.sourceHash,
        environmentVersionId: id(12),
        environment: { ...environment, roles: [role] },
        roleKey: role.roleKey,
        browser: "chromium",
        variables: {},
        secretVersions: [{ secretRef: role.secretRef, versionId: role.secretVersionId }],
        namespace: "managed-attempt",
        attemptNo: 1,
        authAdapters: [
            {
                workspaceId: source.workspaceId,
                versionId: role.authAdapterVersionId,
                configuration,
                contentHash: hash(canonicalBytes(configuration)),
            },
        ],
    };
    return {
        artifact: { source, plan: analysis.cases[0] },
        message: { context: { execution, identity }, secret: [{ token }], locationVersion: 1 },
    };
}

describe("managed Chromium execution", () => {
    let site;
    beforeAll(async () => {
        site = await fixture();
        site.responses.set("/me", { id: identity });
    });
    afterAll(async () => site?.close());

    // run closes its context to finalize retry safety. Allocate a new one per attempt
    // and keep the fixture's initial page out of the observed business requests.
    async function attempt({ context, ...override } = {}) {
        const { run } = await import("../src/managed.mjs");
        const { artifact, message } = managedInput(site.options.environment);
        const page = await site.page.context().browser().newPage();
        const start = site.requests.length;
        const execution = await run(page, artifact, {
            ...message,
            ...override,
            context: { ...message.context, ...context },
        });
        expect(page.isClosed()).toBe(true);
        return { ...execution, requests: site.requests.slice(start) };
    }

    it.each(["PASSED", "FAILED"])("projects only statuses and source ordinals for a %s assertion", async (status) => {
        const receipt = status === "PASSED" ? expected : "private-unexpected-reply";
        site.responses.set("/save", { receipt });
        const { outcome, summary, result, requests } = await attempt();
        expect(outcome).toBe(status);
        expect(requests.map(({ method, path }) => [method, path])).toEqual([
            ["GET", "/me"],
            ["GET", "/"],
            ["POST", "/save"],
        ]);
        expect(requests.every((request) => request.authorization === `Bearer ${token}`)).toBe(true);
        expect(JSON.parse(requests.at(-1).body)).toEqual({ code: inputValue });
        expect(summary).toEqual({
            businessOutcome: status,
            retrySafety: "WRITE_POSSIBLE",
            cleanupStatus: "NOT_REQUIRED",
            truncated: false,
            steps: [
                { status: "PASSED", durationMs: expect.any(Number), assertions: [] },
                { status: "PASSED", durationMs: expect.any(Number), assertions: [] },
                { status, durationMs: expect.any(Number), assertions: [status] },
            ],
            locations: {
                v: 1,
                steps: [
                    { node: 1, refs: [], children: [] },
                    { node: 2, refs: [], children: [] },
                    { node: 3, refs: [1], children: [] },
                ],
            },
        });
        for (const { durationMs } of summary.steps) {
            expect(Number.isInteger(durationMs)).toBe(true);
            expect(durationMs).toBeGreaterThanOrEqual(0);
            expect(durationMs).toBeLessThanOrEqual(4294967295);
        }
        expect(result.steps[2].assertions[0]).toMatchObject({
            status,
            expectedSource: "PROTECTED_CASE",
            expected: null,
            actual: { present: false },
        });
        const projected = JSON.stringify({ summary, result });
        for (const privateValue of [token, inputValue, expected, receipt, "private-policy-marker"]) {
            expect(projected.includes(privateValue)).toBe(false);
        }
    });

    it("omits positions without location negotiation while retaining the verdict", async () => {
        site.responses.set("/save", { receipt: expected });
        const { outcome, summary } = await attempt({ locationVersion: undefined });
        expect(outcome).toBe("PASSED");
        expect(summary.steps.map(({ assertions }) => assertions)).toEqual([[], [], ["PASSED"]]);
        expect(summary).not.toHaveProperty("locations");
    });

    it.each([
        ["unbound credential", { secret: [] }, []],
        ["unexpected authenticated identity", { context: { identity: "another-reader" } }, ["/me"]],
    ])("stops an %s before business requests and publishes no steps", async (_name, override, paths) => {
        const { outcome, summary, requests } = await attempt(override);
        expect(requests.map(({ path }) => path)).toEqual(paths);
        expect(outcome).toBe("ERROR");
        expect(summary).toEqual({
            businessOutcome: "ERROR",
            retrySafety: "UNKNOWN",
            cleanupStatus: "NOT_REQUIRED",
            truncated: false,
            steps: [],
        });
    });

    it("rejects changes to a valid source, plan binding or identity before credential resolution", async () => {
        const { run } = await import("../src/managed.mjs");
        const { artifact, message } = managedInput(site.options.environment);
        const before = site.requests.length;
        const credentials = new Proxy([], {
            get() {
                throw Error("credential read before binding validation");
            },
        });
        for (const [candidate, identity] of [
            [{ ...artifact, source: { ...artifact.source, sourceHash: "0".repeat(64) } }, message.context.identity],
            [{ ...artifact, plan: { ...artifact.plan, caseVersionId: id(87) } }, message.context.identity],
            [artifact, ""],
            [artifact, { id: "not-a-string" }],
        ]) {
            await expect(
                run(site.page, candidate, { context: { ...message.context, identity }, secret: credentials }),
            ).rejects.toThrow("INVALID_MANAGED_CASE");
        }
        expect(site.requests.length).toBe(before);
        expect(site.page.isClosed()).toBe(false);
    });
});
