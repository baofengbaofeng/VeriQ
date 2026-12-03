import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import catalog from "../../../src/shared/operations.generated.json" with { type: "json" };
import { resolveOperation } from "../../../src/main/ipc/policy.ts";

/**
 * 每个生产员工操作都必须有受限宿主实现；设备和内部维护操作不能因为自动生成而进入渲染进程的能力集合。
 */
test("the native catalog covers every employee operation and excludes internal credentials", async () => {
    const api = JSON.parse(
        await readFile(new URL("../../../../packages/contracts/openapi/platform.yaml", import.meta.url), "utf8"),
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
 * 独立员工操作不能额外依赖 Agent 表单来源，合法幂等键上限必须与服务端一致，不把通道限制变成另一套业务规则。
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
