import { test } from "node:test";
import assert from "node:assert/strict";
import { clearRequestIntents, pendingRequest, startRequest, workspaceRequest } from "../../../src/lib/request-intent";
import { pageSelection } from "../../../src/lib/page-selection";
import { planAccess } from "../../../src/features/runs/plan-access";
import { serviceMetadataExport } from "../../../src/features/runtimes/adapters";

test("service metadata exports require independent management and download grants in the selected workspace", () => {
    for (const manage of [false, true])
        for (const download of [false, true])
            for (const execute of [false, true]) {
                const workspace = {
                    id: "current",
                    role: "ADMIN",
                    permissions: [
                        "view",
                        ...(manage ? ["manage_workspace"] : []),
                        ...(download ? ["download"] : []),
                        ...(execute ? ["execute"] : []),
                    ],
                };
                assert.equal(serviceMetadataExport(workspace, "plans").allowed, manage && download);
                assert.equal(serviceMetadataExport(workspace, "agent").allowed, manage && download && execute);
                const archive = { ...workspace, archived: true };
                assert.equal(serviceMetadataExport(archive, "plans").allowed, false);
                assert.equal(serviceMetadataExport(archive, "agent").allowed, false);
                assert.equal(serviceMetadataExport(archive, "deployment").allowed, manage && download);
            }
});

test("live service metadata checks reject a changed workspace, withdrawn grants and a closed view", async (t) => {
    const workspace = { id: crypto.randomUUID(), role: "ADMIN", permissions: ["manage_workspace", "download"] };
    const owner = new AbortController();
    const signal = new AbortController().signal;
    const { authorizeExport } = serviceMetadataExport(workspace, "plans", owner.signal);
    let scope = { workspaceId: workspace.id, role: workspace.role, permissions: workspace.permissions };
    t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
        assert.equal(url, "/api/v1/workspaces/" + workspace.id);
        assert.equal(init.method, "GET");
        return Response.json(scope);
    });
    assert.equal(await authorizeExport(signal), true);
    scope = { ...scope, workspaceId: crypto.randomUUID() };
    assert.equal(await authorizeExport(signal), false);
    scope = { ...scope, workspaceId: workspace.id, permissions: ["manage_workspace"] };
    assert.equal(await authorizeExport(signal), false);
    scope = { ...scope, permissions: workspace.permissions };
    owner.abort();
    await assert.rejects(authorizeExport(signal), { name: "AbortError" });
});

test("lost receipt survives other plans, refresh, and revision changes until acknowledged", async (t) => {
    const saved = new Map<string, string>();
    const storage = {
        getItem: (k: string) => saved.get(k) ?? null,
        setItem: (k: string, v: string) => saved.set(k, v),
        removeItem: (k: string) => saved.delete(k),
    };
    Object.defineProperty(globalThis, "sessionStorage", { value: storage, configurable: true });
    t.after(() => Reflect.deleteProperty(globalThis, "sessionStorage"));
    const replacements = [{ defaultId: crypto.randomUUID(), versionId: crypto.randomUUID() }];
    const a = startRequest("employee", "ws/A", 1, replacements);
    startRequest("employee", "ws/B", 1).finish();
    const refreshed = await import("../../../src/lib/request-intent.ts?reload");
    assert.deepEqual(refreshed.startRequest("employee", "ws/A", 2, []).fileOverrides, replacements);
    assert.equal(refreshed.pendingRequest("employee", "ws/A").revision, 1);
    assert.equal(refreshed.startRequest("employee", "ws/A", 2).key, a.key);
    assert.equal(pendingRequest("other", "ws/A"), undefined);
    a.finish();
    assert.notEqual(startRequest("employee", "ws/A", 1).key, a.key);
    const create = await workspaceRequest("employee", ["create", "qa", "Private title"]);
    assert.equal((await workspaceRequest("employee", ["create", "qa", "Private title"])).key, create.key);
    const edit = await workspaceRequest("employee", ["rename", "ws", 1, "New title"]);
    assert.notEqual((await workspaceRequest("employee", ["rename", "ws", 2, "New title"])).key, edit.key);
    assert.notEqual((await workspaceRequest("employee", ["rename", "ws", 1, "Other title"])).key, edit.key);
    assert.doesNotMatch(JSON.stringify([...saved]), /title/);
    clearRequestIntents();
    assert.equal(pendingRequest("employee", "ws/A"), undefined);
    assert.equal(saved.size, 0);
});

test("plan and token capabilities are independent and selection is page scoped", () => {
    for (const edit of [true, false])
        for (const execute of [true, false]) {
            const workspace = {
                role: "OWNER",
                permissions: ["view", "manage_workspace", ...(edit ? ["edit"] : []), ...(execute ? ["execute"] : [])],
            };
            assert.deepEqual(planAccess(workspace), {
                canEdit: edit && execute,
                canExecute: execute,
                canManageAccounts: true,
                canIssueExecution: execute,
            });
            assert.deepEqual(planAccess({ ...workspace, archived: true }), {
                canEdit: false,
                canExecute: false,
                canManageAccounts: false,
                canIssueExecution: false,
            });
        }
    assert.deepEqual(pageSelection(["a", "b"], ["b", "c"], 3).next, ["a", "b", "c"]);
    assert.deepEqual(pageSelection(["a", "b", "c"], ["b", "c"], 3).next, ["a"]);
    assert.equal(pageSelection(["a", "b"], ["b", "c"], 2).overLimit, true);
});
