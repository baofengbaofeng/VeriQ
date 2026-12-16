import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { resolveOperation } from "../src/main/ipc/policy.ts";
import { operation } from "../src/renderer/ipc/operation.ts";
import catalog from "../src/shared/operations.generated.json" with { type: "json" };

const workspaceId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const targetId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const turnId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

/**
 * Native forms use only the admin interfaces actually invoked by the mounted page; related named operations and
 * nearby non-form operations are checked so the allowlist is not accidentally widened.
 */
test("native forms expose their named member, invitation, plan and CI operations", () => {
    for (const name of [
        "listMembers",
        "updateMember",
        "removeMember",
        "listInvitations",
        "inviteMember",
        "revokeInvitation",
        "archiveWorkspace",
        "listExecutionPlans",
        "listServiceAccounts",
        "createServiceAccount",
        "disableServiceAccount",
        "listServiceTokens",
        "issueServiceToken",
        "revokeServiceToken",
    ])
        assert.ok(Object.hasOwn(catalog, name), name);
    for (const operation of [
        "createWorkspace",
        "renameWorkspace",
        "acknowledgeNotificationAgentReply",
        "subscribeNotificationInbox",
    ])
        assert.ok(Object.hasOwn(catalog, operation), operation);
    const plan = {
        operation: "createExecutionPlan",
        params: { workspaceId },
        data: {
            name: "Native plan",
            suiteVersionId: targetId,
            environmentVersionId: targetId,
            browsers: ["chromium"],
            runtimeIds: [targetId],
            overlapPolicy: "QUEUE",
            maxCaseRetries: 0,
            roleKeys: ["reader"],
            variables: {},
        },
    };
    assert.deepEqual(resolveOperation(plan, workspaceId), {
        method: "POST",
        path: `/api/v1/workspaces/${workspaceId}/execution-plans`,
        kind: "json",
        data: plan.data,
    });
    assert.throws(() => resolveOperation({ operation: "createExecutionPlan" }, workspaceId), /IPC_PAYLOAD_INVALID/);
    assert.throws(() => resolveOperation(plan, targetId), /WORKSPACE_SCOPE_MISMATCH/);
});

/**
 * Check every existing desktop operation against the receipt parameters of the shared contract, so new business writes
 * do not accidentally carry a receipt or miss a receipt entry point that should be supported.
 */
test("every Desktop receipt flag matches the canonical AgentFormOrigin operation parameter", () => {
    const spec = JSON.parse(
        readFileSync(new URL("../../../packages/contracts/openapi/platform.yaml", import.meta.url), "utf8"),
    );
    type SpecOperation = { operationId: string; parameters?: { $ref?: string }[] };
    const specOperations = Object.values(spec.paths as Record<string, Record<string, SpecOperation>>).flatMap(
        (methods) => Object.values(methods),
    );
    const marked = new Set(
        specOperations
            .filter((op) =>
                op.parameters?.some((parameter) => parameter.$ref === "#/components/parameters/AgentFormOrigin"),
            )
            .map((op) => op.operationId),
    );
    for (const [name, entry] of Object.entries(catalog)) {
        assert.equal("agentForm" in entry && entry.agentForm === true, marked.has(name), name);
    }
});

test("Desktop token writes share the employee contract with optional form attribution", () => {
    const issue = {
        operation: "issueServiceToken",
        params: { workspaceId, serviceAccountId: targetId },
        data: { purpose: "EXECUTION", operations: ["trigger"], planIds: [targetId] },
    };
    const revoke = {
        operation: "revokeServiceToken",
        params: { workspaceId, serviceAccountId: targetId, tokenId: targetId },
        data: {},
    };
    for (const input of [issue, revoke]) {
        assert.equal(resolveOperation(input, workspaceId).method, "POST");
        assert.equal(resolveOperation({ ...input, agentFormTurnId: turnId }, workspaceId).agentFormTurnId, turnId);
    }
    assert.equal(resolveOperation({ ...issue, data: { purpose: "RUNTIME_ENROLLMENT" } }, workspaceId).method, "POST");
});

/**
 * Besides the path, device authorization also selects the target space in the body; both entry points must be
 * checked against the window's current workspace before any network request.
 */
test("enrollment approval and runtime grants bind the validated request body to the active workspace", () => {
    const commands = [
        {
            operation: "approveEnrollment",
            params: { enrollmentId: targetId },
            data: { workspaceId, private: true, sharedWithUserIds: [], userCode: "ABCDEFGHIJKL" },
        },
        {
            operation: "updateRuntimeGrants",
            params: { workspaceId, runtimeId: targetId },
            data: { workspaceId, userIds: [], sharedWithWorkspace: true },
        },
    ];
    for (const command of commands) {
        assert.throws(
            () => resolveOperation({ ...command, data: { ...command.data, workspaceId: targetId } }, workspaceId),
            /WORKSPACE_SCOPE_MISMATCH/,
        );
        assert.throws(() => resolveOperation(command, undefined), /WORKSPACE_SCOPE_MISMATCH/);
        assert.equal(resolveOperation({ ...command, agentFormTurnId: turnId }, workspaceId).agentFormTurnId, turnId);
    }
});

/**
 * The inbox reads notifications as the currently signed-in user, and only operations on a specific notification may
 * be associated with a form; bulk marking and queries must not accept a receipt reference.
 */
test("personal inbox uses fixed actor-scoped operations and only single-item receipt writes", () => {
    const params = { notificationId: targetId };
    for (const [operation, suffix] of [
        ["markNotificationRead", "read"],
        ["acceptNotificationInvitation", "accept"],
    ]) {
        const request = resolveOperation({ operation, params, data: {}, agentFormTurnId: turnId }, workspaceId);
        assert.equal(request.path, `/api/v1/notifications/${targetId}/${suffix}`);
        assert.equal(request.agentFormTurnId, turnId);
        assert.equal(request.method, "POST");
    }
    const reads = [
        { operation: "listNotifications", query: { unread: true, page: 1, size: 10 } },
        { operation: "getNotification", params },
        { operation: "markAllNotificationsRead", data: { through: new Date(0).toISOString() } },
    ];
    for (const read of reads) {
        assert.match(resolveOperation(read, workspaceId).path, /^\/api\/v1\/notifications/);
        assert.throws(() => resolveOperation({ ...read, agentFormTurnId: turnId }, workspaceId), /IPC_PAYLOAD_INVALID/);
        assert.throws(
            () => resolveOperation({ ...read, params: { ...read.params, workspaceId } }, workspaceId),
            /IPC_PAYLOAD_INVALID/,
        );
    }
});

/**
 * Exercise the renderer URL conversion and the host allowlist together, including overview continuation pages.
 */
test("notification overview crosses the host boundary with typed delivery ordering", () => {
    for (const page of [1, 2]) {
        const path = `/notifications?page=${page}&size=25&unread=true&deliveryOrder=true`;
        assert.throws(() => operation(path + "&deliveryOrder=false", "GET"), /INVALID/);
        assert.throws(() => operation("/notifications?deliveryOrder=1", "GET"), /INVALID/);
        const command = operation(path, "GET");
        assert.equal(command.operation, "listNotifications");
        assert.equal(resolveOperation(command, workspaceId).path, "/api/v1" + path);
        assert.deepEqual(command.query, { page, size: 25, unread: true, deliveryOrder: true });
        for (const query of [{ deliveryOrder: "true" }, { unsupported: true }])
            assert.throws(() => resolveOperation({ ...command, query }, workspaceId), /IPC_PAYLOAD_INVALID/);
    }
});

test("declared multi-select filters preserve every value through renderer and host validation", () => {
    const base = "/workspaces/" + workspaceId;
    for (const path of [
        base + "/runs/" + targetId + "/system-logs?levels=INFO&levels=ERROR",
        base + "/test-defects?state=OPEN%2CCLOSED&source=MANUAL%2CAUTOMATED",
        base + "/manual-tests?assigneeIds=" + targetId + "%2C" + turnId + "&states=PENDING%2CPASSED",
        base + "/requirement-documents?parseStatuses=PENDING%2CPARSED&submitterIds=" + targetId + "%2C" + turnId,
        "/notifications?kinds=WORKSPACE_INVITED%2CRUN_FINISHED",
    ]) {
        assert.equal(resolveOperation(operation(path, "GET"), workspaceId).path, "/api/v1" + path);
    }
    const logs = operation(base + "/runs/" + targetId + "/system-logs", "GET");
    for (const levels of [[], [""], [1], ["x".repeat(17)], Array(101).fill("INFO")]) {
        assert.throws(() => resolveOperation({ ...logs, query: { levels } }, workspaceId), /IPC_PAYLOAD_INVALID/);
    }
    for (const path of [
        base + "/manual-tests?assigneeIds=" + targetId + "%2Cunknown",
        "/notifications?kinds=RUN_STARTED%2Cunknown",
        "/notifications?kinds=RUN_STARTED&kinds=RUN_FINISHED",
    ]) {
        assert.throws(() => resolveOperation(operation(path, "GET"), workspaceId), /IPC_PAYLOAD_INVALID/);
    }
});
