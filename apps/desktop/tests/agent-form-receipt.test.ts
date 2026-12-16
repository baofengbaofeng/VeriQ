/**
 * Use real host request parsing and session sending to verify the form-origin marker for resource draft updates,
 * and ordinary reads and unrelated requests do not carry the turn identifier.
 */
import { employeeAuthorization } from "./support/employee-authorization";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Session } from "electron";
import { HostSession } from "../src/main/auth/session.ts";
import { resolveOperation } from "../src/main/ipc/policy.ts";
import httpDataset from "../../../packages/contracts/fixtures/http-dataset.json" with { type: "json" };

const workspaceId = "22222222-2222-4222-8222-222222222222";
const resourceId = "33333333-3333-4333-8333-333333333333";
const turnId = "44444444-4444-4444-8444-444444444444";
const draft = {
    operation: "updateDraft",
    params: { workspaceId, resourceId },
    data: { revision: 1, content: { kind: "DATASET", document: httpDataset } },
} as const;

test("native DATASET draft writes send only the validated turn identifier on their ordinary host request", async () => {
    const sent: { url: string; headers: Headers }[] = [];
    const host = new HostSession(
        {
            fetch: async (url, init) => {
                sent.push({ url: String(url), headers: new Headers(init?.headers) });
                return Response.json({ data: {} });
            },
            clearStorageData: async () => {},
        } as Pick<Session, "fetch" | "clearStorageData">,
        "https://desktop.invalid",
        undefined,
        employeeAuthorization(),
    );
    host.workspace = { id: workspaceId, key: "one", name: "One", role: "EDITOR", archived: false, createdAt: "" };
    await host.cloud({ ...draft, agentFormTurnId: turnId });
    await host.cloud(draft);
    assert.equal(
        sent[0]?.url,
        `https://desktop.invalid/api/v1/workspaces/${workspaceId}/resources/${resourceId}/draft`,
    );
    assert.equal(sent[0]?.headers.get("X-VeriQ-Agent-Form"), turnId);
    assert.equal(sent[1]?.headers.get("X-VeriQ-Agent-Form"), null);
    assert.equal(sent[0]?.headers.get("Origin"), null);
    assert.equal(sent[0]?.headers.get("Authorization"), "Bearer synthetic-access");
});

test("the Desktop host rejects form receipt references on reads and unrelated commands", () => {
    const read = { operation: "listResources", params: { workspaceId } };
    for (const input of [
        { ...read, agentFormTurnId: turnId },
        { operation: "getWorkspaceAudit", params: { workspaceId }, agentFormTurnId: turnId },
        { ...draft, agentFormTurnId: "arbitrary" },
        { ...draft, agentFormTurnId: `${turnId}\nInjected: value` },
        { ...draft, headers: { "X-VeriQ-Agent-Form": turnId } },
    ])
        assert.throws(() => resolveOperation(input, workspaceId));
    assert.throws(() => resolveOperation({ ...draft, agentFormTurnId: turnId }, resourceId));
});
