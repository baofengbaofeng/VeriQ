import { test } from "node:test";
import assert from "node:assert/strict";
import { clearRequestIntents, pendingRequest, startRequest, workspaceRequest } from "../../../src/lib/request-intent";
import { pageSelection } from "../../../src/lib/page-selection";
import { planAccess } from "../../../src/features/runs/plan-access";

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
