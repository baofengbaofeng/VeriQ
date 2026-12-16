/**
 * The embedded workspace's navigation scope is bound to the card the employee sees, checking all product
 * entries, dataset list and detail switching, and external-address and cross-space rejection paths.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { WorkspaceCapability } from "../../../src/features/agent/forms/workspace-forms";
import { formDestination } from "../../../src/app/agent-forms/form-destination";
import { inlineFormPath } from "../../../src/app/agent-forms/inline-form-routes";

const workspaceId = "11111111-1111-4111-8111-111111111111";
const dataset = "22222222-2222-4222-8222-222222222222";
const cases: WorkspaceCapability[] = [
    "ENVIRONMENT",
    "FIXTURE",
    "HTTP_DATASET",
    "AUTH_CREDENTIALS",
    "DEVICE_ACCESS",
    "DEVICE_CREDENTIAL_DELIVERY",
    "CI_PLAN_TOKENS",
    "WORKSPACE_MEMBERS",
    "AI_PROVIDERS",
    "NOTIFICATION_INBOX",
    "WORKSPACE_ARCHIVE",
    "REPORT_EVIDENCE",
    "WORKSPACE_AUDIT",
];

test("every Web card admits its fixed route and settings tab", () => {
    for (const capability of cases) {
        const destination = formDestination({ type: "OPEN_WORKSPACE_FORM", workspaceId, capability }, "web");
        assert.ok(destination?.platform === "web");
        assert.equal(inlineFormPath({ workspaceId, capability }, destination.href), destination.href);
    }
});

test("dataset drilldown and return retain the pinned workspace", () => {
    for (const path of ["/resources/datasets", `/resources/datasets/${dataset}`]) {
        assert.equal(
            inlineFormPath({ workspaceId, capability: "HTTP_DATASET" }, path),
            `${path}?workspaceId=${workspaceId}&fromAgentForm=1`,
        );
    }
});

test("foreign workspaces, origins, capabilities, settings tabs and invalid IDs cannot replace the panel", () => {
    for (const path of [
        `/resources/datasets?workspaceId=${dataset}`,
        "//example.org/resources/datasets",
        "https://example.org/resources/datasets",
        "/resources/datasets/not-an-id",
        "/runtimes",
        `/resources/datasets?workspaceId=${workspaceId}&workspaceId=${dataset}`,
        "/resources/datasets?surprise=1",
    ]) {
        assert.equal(inlineFormPath({ workspaceId, capability: "HTTP_DATASET" }, path), undefined);
    }
    assert.equal(inlineFormPath({ workspaceId, capability: "AI_PROVIDERS" }, "/workspaces?tab=members"), undefined);
    assert.equal(inlineFormPath({ workspaceId, capability: "LOCAL_RETENTION" }, "/reports"), undefined);
});

test("notification detail and its own workspace report stay inside the private router", () => {
    const scope = { workspaceId, capability: "NOTIFICATION_INBOX" } as const;
    const details = `/notifications?notificationId=${dataset}`;
    const report = `/reports?workspaceId=${workspaceId}&runId=${dataset}`;
    assert.equal(inlineFormPath(scope, details), details);
    assert.equal(inlineFormPath(scope, report), report);
    for (const path of [
        `/reports?workspaceId=${dataset}&runId=${dataset}`,
        `/reports?runId=${dataset}`,
        "/reports",
        "/agent",
    ]) {
        assert.equal(inlineFormPath(scope, path), undefined);
    }
});

// The same capability may only enter the detail of its fixed resource type and may not use a new route to
// cross spaces or open another capability's resources.
for (const [capability, list] of [
    ["FIXTURE", "/resources/fixtures"],
    ["ENVIRONMENT", "/resources/environments"],
] as const) {
    test(`${capability} details retain the pinned workspace and capability`, () => {
        const scope = { workspaceId, capability };
        assert.equal(
            inlineFormPath(scope, `${list}/${dataset}`),
            `${list}/${dataset}?workspaceId=${workspaceId}&fromAgentForm=1`,
        );
        assert.equal(inlineFormPath(scope, `${list}/${dataset}?workspaceId=${dataset}`), undefined);
        assert.equal(inlineFormPath(scope, `/resources/cases/${dataset}`), undefined);
        assert.equal(inlineFormPath(scope, `${list}/not-an-id`), undefined);
    });
}
