import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import catalog from "../../../src/shared/operations.generated.json" with { type: "json" };
import { resolveOperation } from "../../../src/main/ipc/policy.ts";

/**
 * Every production employee operation must have a restricted host implementation; device and internal maintenance
 * operations must not enter the renderer process's capability set simply because they are auto-generated.
 */
test("the native catalog covers every employee operation and excludes internal credentials", async () => {
    const api = JSON.parse(
        await readFile(new URL("../../../../../packages/contracts/openapi/platform.yaml", import.meta.url), "utf8"),
    );
    for (const [path, methods] of Object.entries(api.paths)) {
        for (const operation of Object.values(
            methods as Record<
                string,
                { operationId: string; security: Record<string, unknown>[]; "x-veriq-host-only"?: boolean }
            >,
        )) {
            if (operation["x-veriq-host-only"]) {
                assert.equal(Object.hasOwn(catalog, operation.operationId), false, operation.operationId);
            } else if (operation.security.some((item) => "EmployeeOAuth" in item)) {
                assert.ok(Object.hasOwn(catalog, operation.operationId), operation.operationId);
            } else if (path.startsWith("/internal/")) {
                assert.equal(Object.hasOwn(catalog, operation.operationId), false, operation.operationId);
            }
        }
    }
    assert.throws(() => resolveOperation({ operation: "login", data: {} }, undefined), /IPC_OPERATION_DENIED/);
    assert.throws(() => resolveOperation({ operation: "submitDesktopAudit" }, undefined), /IPC_OPERATION_DENIED/);
});

/**
 * A standalone employee operation must not additionally depend on an Agent form origin, and the valid idempotency
 * key limit must match the server, so the channel limit does not become a separate set of business rules.
 */
test("ordinary employee CI management and 160 character keys remain available", () => {
    const workspaceId = "11111111-1111-4111-8111-111111111111";
    const planId = "22222222-2222-4222-8222-222222222222";
    assert.equal(
        resolveOperation(
            {
                operation: "triggerExecutionPlan",
                params: { workspaceId, planId },
                data: {},
                idempotencyKey: "a".repeat(160),
            },
            workspaceId,
        ).idempotencyKey?.length,
        160,
    );
    assert.equal(resolveOperation({ operation: "listAccountSessions" }, undefined).path, "/api/v1/account/sessions");
});
