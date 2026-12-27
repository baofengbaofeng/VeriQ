import assert from "node:assert/strict";
import test from "node:test";
import { tableWorkbook } from "../../../src/components/table-export";
import { CloudIdentityAdapter } from "../../../src/features/workspaces/identities/identity-adapter";
import {
    canPreviewStepFiles,
    canReadCloudEvidence,
    hasWorkspacePermission,
} from "../../../src/features/workspaces/workspace-access";
import { ApiError } from "../../../src/transport/api";

const workspaceId = crypto.randomUUID();
const root = `/api/v1/workspaces/${workspaceId}`;
const identity = new CloudIdentityAdapter(workspaceId);
const signal = new AbortController().signal;

test("an archive may retain environment history without granting download or restoring live management", async (t) => {
    let membership: Record<string, unknown> = {};
    const read = t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
        assert.equal(url, root);
        assert.equal(init.method, "GET");
        assert.equal(init.signal, signal);
        return Response.json({ workspaceId, role: "OWNER", ...membership });
    });
    const both = ["manage_environment", "download"];
    const scenarios: [Record<string, unknown>, boolean][] = [
        [{ permissions: [] }, false],
        [{ permissions: ["edit", "download"] }, false],
        [{ permissions: ["manage_environment"] }, false],
        [{ permissions: both, role: "VIEWER" }, true],
        [{ permissions: both, workspaceId: crypto.randomUUID() }, false],
        [{ permissions: ["download"], archived: true }, false],
        [{ permissions: ["download"], archivedEnvironment: true }, false],
        [{ permissions: ["download"], archived: true, archivedEnvironment: true }, true],
        [{ permissions: [], archived: true, archivedEnvironment: true }, false],
    ];
    for (const [scope, allowed] of scenarios) {
        membership = scope;
        assert.equal(await identity.authorizeExport(signal), allowed);
    }
    assert.equal(read.mock.callCount(), scenarios.length);
});

test("revoking only download between fresh workspace reads stops a completed identity workbook", async (t) => {
    let reads = 0;
    const sequence: string[] = [];
    t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
        assert.equal(init.signal, signal);
        if (url === root) {
            sequence.push("scope");
            return Response.json({
                workspaceId,
                role: "OWNER",
                permissions: ++reads === 1 ? ["download", "manage_environment"] : ["manage_environment"],
            });
        }
        sequence.push("versions");
        assert.equal(url, `${root}/credentials?page=1&size=100&revoked=false&sort=createdAt%3Adesc`);
        return Response.json({
            page: 1,
            size: 100,
            total: 1,
            totalPages: 1,
            items: [
                {
                    versionId: crypto.randomUUID(),
                    secretRef: "demo",
                    revoked: false,
                    allowedIdentityIds: [],
                    createdAt: "2026-01-01T00:00:00Z",
                },
            ],
        });
    });
    await assert.rejects(
        tableWorkbook(
            {
                key: workspaceId,
                authorize: identity.authorizeExport,
                read: (page, size, active) =>
                    identity.credentials({ page, size, revoked: false, sort: "createdAt:desc" }, active),
            },
            [{ label: "Reference", value: (record) => record.secretRef }],
            1,
            signal,
        ),
        /Export permission revoked/,
    );
    assert.deepEqual(sequence, ["scope", "versions", "scope"]);
});

test("a permission error or view cancellation must never reuse the previous successful decision", async (t) => {
    const owner = new AbortController();
    let index = 0;
    t.mock.method(globalThis, "fetch", () => {
        if (++index === 2) return Response.json({ code: "FORBIDDEN", message: "Denied" }, { status: 403 });
        if (index === 3) owner.abort();
        return Response.json({ workspaceId, role: "OWNER", permissions: ["manage_environment", "download"] });
    });
    assert.equal(await identity.authorizeExport(signal), true);
    await assert.rejects(
        identity.authorizeExport(signal),
        (error) => error instanceof ApiError && error.status === 403,
    );
    await assert.rejects(identity.authorizeExport(owner.signal), { name: "AbortError" });
});

test("the two version queries preserve independent server filters, paging, exact IDs and explicit false", async (t) => {
    const versionId = crypto.randomUUID();
    const expected = [
        [
            "credentials",
            { page: "7", size: "10", q: "test / Q+", revoked: "false", distinctRef: "false", identityId: "user&1" },
        ],
        ["auth-adapters", { page: "2", size: "50", sort: "kind:asc,createdAt:desc", kind: "BROWSER_SSO", versionId }],
    ] as const;
    let count = 0;
    t.mock.method(globalThis, "fetch", (path: string, init: RequestInit) => {
        const url = new URL(path, "http://localhost");
        const [table, query] = expected[count++];
        assert.equal(url.pathname, `${root}/${table}`);
        assert.deepEqual(Object.fromEntries(url.searchParams), query);
        assert.equal(init.method, "GET");
        assert.equal(init.body, undefined);
        assert.equal(init.signal, signal);
        return Response.json({
            items: [],
            page: Number(query.page),
            size: Number(query.size),
            total: 0,
            totalPages: 0,
        });
    });
    await identity.credentials(
        { page: 7, q: "test / Q+", revoked: false, distinctRef: false, identityId: "user&1" },
        signal,
    );
    await identity.adapters(
        { page: 2, size: 50, q: "", sort: "kind:asc,createdAt:desc", kind: "BROWSER_SSO", versionId },
        signal,
    );
    assert.equal(count, 2);
});

test("secrets stay in create and rotation bodies, references stay in one path segment", async (t) => {
    const value = { custom: { fixture: crypto.randomUUID() } };
    const ref = "demo /v1?slot=1#tag";
    const id = crypto.randomUUID();
    const encoded = encodeURIComponent(ref);
    const allowedIdentityIds = ["first", "second"];
    const config = { kind: "HTTP_SESSION", identityPath: "/me", identityPointer: "/id", loginPath: "/login" } as const;
    const expected: [string, unknown][] = [
        ["/credentials", { secretRef: ref, value, allowedIdentityIds }],
        [`/credentials/${encoded}/versions`, { value, allowedIdentityIds }],
        [`/credentials/${encoded}/versions/${id}/revoke`, {}],
        ["/auth-adapters", { configuration: config }],
        [`/auth-adapters/${id}/revoke`, {}],
    ];
    let count = 0;
    t.mock.method(globalThis, "fetch", (path: string, init: RequestInit) => {
        const [suffix, body] = expected[count++];
        assert.equal(path, root + suffix);
        assert.equal(init.method, "POST");
        assert.equal(init.credentials, "same-origin");
        assert.equal(init.signal, signal);
        const headers = new Headers(init.headers);
        assert.ok(headers.has("X-CSRF-Token"));
        assert.ok(!JSON.stringify([...headers]).includes(value.custom.fixture));
        assert.deepEqual(JSON.parse(String(init.body)), body);
        return Response.json({ id });
    });
    await identity.credential(ref, value, allowedIdentityIds, false, signal);
    await identity.credential(ref, value, allowedIdentityIds, true, signal);
    await identity.revokeCredential(ref, id, signal);
    await identity.createAdapter(config, signal);
    await identity.revokeAdapter(id, signal);
    assert.equal(count, expected.length);
});

test("step inputs, raw report artifacts and owner-only settings use separate effective grants", () => {
    const step = { role: "ADMIN", permissions: ["download", "execute"] };
    assert.equal(canPreviewStepFiles(step), true);
    assert.equal(canReadCloudEvidence(step), false);
    const cloud = { role: "OWNER", permissions: ["download", "manage_environment"] };
    assert.equal(canReadCloudEvidence(cloud), true);
    assert.equal(canPreviewStepFiles(cloud), false);
    assert.equal(canPreviewStepFiles({ role: "VIEWER", permissions: ["edit", "download"] }), true);
    assert.equal(canPreviewStepFiles({ role: "OWNER", permissions: ["edit", "execute"] }), false);
    for (const permission of ["ownership", "manage_role_policy", "read_security_audit"] as const) {
        assert.equal(hasWorkspacePermission("OWNER", permission), true);
        assert.equal(hasWorkspacePermission("ADMIN", permission), false);
        assert.equal(hasWorkspacePermission({ role: "OWNER", permissions: [] }, permission), false);
    }
    assert.equal(hasWorkspacePermission("EDITOR", "edit"), true);
    assert.equal(hasWorkspacePermission("EXECUTOR", "edit"), false);
    assert.equal(hasWorkspacePermission("VIEWER", "read_audit"), true);
    assert.equal(hasWorkspacePermission(undefined, "view"), false);
});
