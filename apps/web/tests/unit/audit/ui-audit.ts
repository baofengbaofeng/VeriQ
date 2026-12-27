import { requirePresent } from "@veriq/contracts/required";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { auditMessages } from "../../../src/features/audit/audit-messages";
import { auditActions, browserAuditRoute, UiAuditQueue } from "../../../src/features/audit/ui-audit";

const alice = "70bc3123-115c-44ee-9fa2-20a07da4960c";
const bob = "f268dc01-051d-44a8-b249-4a6a712b6077";
const workspace = "bb39af1d-5ae7-4cfa-81dd-291c1fec497d";

function localStorageFixture() {
    const entries = new Map<string, string>();
    return {
        get length() {
            return entries.size;
        },
        key: (index: number) => [...entries.keys()][index] ?? null,
        getItem: (key: string) => entries.get(key) ?? null,
        setItem: (key: string, value: string) => void entries.set(key, value),
        removeItem: (key: string) => void entries.delete(key),
        entries,
    };
}

test("UI replay survives reload and is isolated from a new account", () => {
    const storage = localStorageFixture();
    const queue = new UiAuditQueue(alice, storage);
    queue.record("viewResource", "success", workspace);
    const pending = queue.batch();
    assert.equal(pending.accountId, alice);
    assert.equal(pending.events[0]?.workspaceId, workspace);
    assert.equal(pending.events.length, 1);
    assert.deepEqual(new UiAuditQueue(bob, storage).batch().events, []);
    const reloaded = new UiAuditQueue(alice, storage);
    assert.deepEqual(reloaded.batch(), pending);
    assert.equal(reloaded.acknowledge(pending, [workspace]), false);
    assert.deepEqual(reloaded.batch(), pending);
    assert.equal(reloaded.acknowledge(pending, [requirePresent(pending.events[0]).id]), true);
    assert.deepEqual(reloaded.batch().events, []);
});

test("UI events send only fixed metadata and never copy arbitrary properties from storage", () => {
    const storage = localStorageFixture();
    const queue = new UiAuditQueue(alice, storage);
    queue.record("copyInvitationLink", "success");
    const key = requirePresent(storage.key(0));
    const event = requirePresent(queue.batch().events[0]);
    storage.setItem(key, JSON.stringify({ ...event, secret: "must not be transmitted", accountId: bob }));
    assert.deepEqual(queue.batch().events, [event]);
    storage.setItem(key, JSON.stringify({ ...event, action: "unknown-action" }));
    assert.deepEqual(queue.batch().events, []);
});

test("route classification omits raw IDs, authentication URLs and unknown paths", () => {
    assert.deepEqual(browserAuditRoute(`/resources/datasets/${workspace}`), {
        action: "viewResource",
        scoped: true,
    });
    assert.equal(browserAuditRoute("/reset/confirm"), undefined);
    assert.equal(browserAuditRoute("/unknown/path"), undefined);
    assert.equal(browserAuditRoute("/ai/settings"), undefined);
    assert.deepEqual(browserAuditRoute("/ai/generation-analysis"), {
        action: "viewAiGenerationAnalysis",
        scoped: true,
    });
    const openapi = JSON.parse(
        readFileSync(new URL("../../../../../packages/contracts/openapi/platform.yaml", import.meta.url), "utf8"),
    );
    const { UiAuditEvent, DesktopAuditEvent } = openapi.components.schemas;
    assert.deepEqual(new Set(auditActions), new Set(UiAuditEvent.properties.action.enum));
    for (const event of [UiAuditEvent, DesktopAuditEvent]) {
        for (const action of event.properties.action.enum) {
            const labels = auditMessages["Audit action " + action];
            assert.ok(
                labels?.every((label) => label.trim() && label !== action),
                action,
            );
        }
    }
});

test("each worker delivery phase has a distinct bilingual operation label", () => {
    const phases = ["SENDING", "SENT", "RETRY", "DEAD", "UNKNOWN"];
    const labels = phases.map((phase) => auditMessages["Audit action delivery." + phase]);
    for (const language of [0, 1]) {
        const localized = labels.map((pair) => pair?.[language]);
        assert.ok(localized.every((label) => label?.trim() && label !== auditMessages["Other operation"]?.[language]));
        assert.equal(new Set(localized).size, phases.length);
    }
});
