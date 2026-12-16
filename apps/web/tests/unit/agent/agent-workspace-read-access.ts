/**
 * Use a real query cache to verify workspace and owner isolation, and confirm that a stale authorization
 * snapshot cannot revoke or restore another generation's permission.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { QueryClient } from "@tanstack/react-query";
import { ApiError } from "../../../src/transport/api";
import { agentWorkspaceReadAccess } from "../../../src/features/agent/sessions/workspace-read-access";

const forbidden = new ApiError("WORKSPACE_FORBIDDEN", "Workspace not readable", 403, "read-denied");

test("workspace Agent read denial cancels shared work and removes only the denied owner's cache", () => {
    const cache = new QueryClient();
    const scope = new AbortController();
    const conversation = agentWorkspaceReadAccess(cache, "workspace-a", "owner-a", scope.signal);
    const settings = agentWorkspaceReadAccess(cache, "workspace-a", "owner-a", scope.signal);
    assert.equal(settings, conversation);
    for (const other of [
        agentWorkspaceReadAccess(cache, "workspace-b", "owner-a", scope.signal),
        agentWorkspaceReadAccess(cache, "workspace-a", "owner-b", scope.signal),
        agentWorkspaceReadAccess(cache, "workspace-a", "owner-a", new AbortController().signal),
        agentWorkspaceReadAccess(new QueryClient(), "workspace-a", "owner-a", scope.signal),
    ]) {
        assert.notEqual(other, conversation);
    }

    const privateSettings = ["workspace", "workspace-a", "agent", "owner-a", "settings"];
    const privateOptions = ["workspace", "workspace-a", "agent", "owner-a", "provider-details", "provider"];
    const otherOwner = ["workspace", "workspace-a", "agent", "owner-b", "settings"];
    const otherWorkspace = ["workspace", "workspace-b", "agent", "owner-a", "settings"];
    const unrelated = ["workspace", "workspace-a", "runs", "owner-a"];
    for (const key of [privateSettings, privateOptions, otherOwner, otherWorkspace, unrelated]) {
        cache.setQueryData(key, true);
    }

    const read = conversation.getState();
    assert.equal(read.status, "allowed");
    let calls = 0;
    const unsubscribe = settings.subscribe(() => {
        calls += 1;
        assert.equal(settings.getState().status, "denied");
        assert.equal(read.controller.signal.aborted, true);
        assert.equal(cache.getQueryData(privateSettings), undefined);
        assert.equal(cache.getQueryData(privateOptions), undefined);
    });
    conversation.deny(read, new Error("Request network failure"));
    assert.equal(calls, 0);
    assert.equal(read.controller.signal.aborted, false);
    conversation.deny(read, forbidden);
    assert.equal(calls, 1);
    for (const key of [otherOwner, otherWorkspace, unrelated]) {
        assert.equal(cache.getQueryData(key), true);
    }
    unsubscribe();
    cache.clear();
});

test("workspace Agent permission recovery cannot apply a previous denial or cancel a fresh grant", () => {
    const cache = new QueryClient();
    const access = agentWorkspaceReadAccess(cache, "workspace", "owner");
    const first = access.getState();
    access.deny(first, forbidden);
    const firstDenial = access.getState();
    assert.equal(firstDenial.status, "denied");
    access.restore(firstDenial);
    const second = access.getState();
    assert.equal(second.status, "allowed");

    access.deny(first, forbidden);
    assert.equal(access.getState(), second);
    assert.equal(second.controller.signal.aborted, false);

    access.deny(second, forbidden);
    const secondDenial = access.getState();
    assert.equal(secondDenial.status, "denied");
    access.restore(firstDenial);
    assert.equal(access.getState(), secondDenial);

    access.restore(secondDenial);
    const third = access.getState();
    assert.equal(third.status, "allowed");
    assert.notEqual(third, second);
    assert.equal(third.controller.signal.aborted, false);
});
