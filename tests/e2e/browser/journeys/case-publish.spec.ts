import { createServer } from "node:http";
import { once } from "node:events";
import { planAssets } from "../support/plan-assets";
import { withDatasetSource } from "../support/dataset-source";
import { createWorkspace, loginSession, currentSession } from "../support/control-session";
import { installed, signInAdministrator } from "../support/install-console";
import { requirePresent } from "../../../../packages/contracts/src/required.ts";
import { test } from "../support/editor-fixture";
import { origin as testOrigin } from "../support/editor-fixture";
import {
    chooseLanguage,
    chooseWorkspace,
    openWorkspaceMenu,
    workspaceOption,
    workspacePicker,
} from "../support/console-controls";
import { createHash, randomUUID } from "node:crypto";
import { expect, type Locator, type Page, type Response } from "@playwright/test";
import type { ResourceDocumentV1, ResourceKind } from "@veriq/contracts";
import { withCleanup } from "../support/case-profile-cleanup";
import { holdValidationReceipt } from "../support/hold-validation-receipt";
import {
    acknowledgeOperation,
    editorScope,
    closeResourceEditor,
    resourceCreateForm,
    openResourceCreateForm,
    selectResourceOption,
    createResource,
    saveDraft,
    applyDocument,
    managedCompiler,
    queueValidation,
    replaceEditorJson,
} from "../support/editor-fixture";
test.beforeEach(async ({ page }) => {
    await installed(page);
});

const rotationReferenceHint = "Choose the existing reference to update, for example browser_login.";

/**
 * Credential operations switch through actual menu interaction, check the overlay's appearance and select
 * from its accessible options, avoiding native select APIs masking component replacement issues.
 */
async function chooseCredentialOperation(page: Page, choice: "Create reference" | "New version") {
    await page.getByRole("combobox", { name: "Operation", exact: true }).click();
    const choices = page.getByRole("listbox");
    await expect(choices).toHaveCSS("border-radius", "16px");
    await choices.getByRole("option", { name: choice, exact: true }).click();
}

/**
 * At desktop width, verify by the browser's actual positions that the left and right controls are equal
 * width, equal height, and on the same row; switching the right control's type must not change the first-row
 * layout.
 */
async function expectCredentialTargetHalves(operation: Locator, reference: Locator) {
    const [left, right] = await Promise.all([operation.boundingBox(), reference.boundingBox()]);
    if (!left || !right) throw new Error("Expected both credential target controls to be visible");
    expect(right.x).toBeGreaterThan(left.x);
    expect(Math.abs(left.y - right.y)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(left.width - right.width)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(left.height - right.height)).toBeLessThanOrEqual(0.5);
}

async function newStepItem(page: Page, name: string) {
    await page.getByRole("region", { name, exact: true }).getByRole("button", { name: "Create", exact: true }).click();
    const editor = page.getByRole("dialog", { name: "Create " + name, exact: true });
    await expect(editor).toBeVisible();
    return editor;
}
async function saveStepDialog(page: Page) {
    const active = page.getByRole("dialog").last();
    const dialog = await active.elementHandle();
    if (!dialog) throw new Error("Step editor is missing");
    await active.getByRole("button", { name: "Save", exact: true }).press("Enter");
    await dialog.waitForElementState("hidden");
}

async function editCaseAssertion(page: Page) {
    await page.getByRole("button", { name: "Edit step open", exact: true }).click();
    await page.getByRole("button", { name: "Edit match", exact: true }).click();
}
async function saveCaseAssertion(page: Page) {
    await saveStepDialog(page);
    await saveStepDialog(page);
}
test("resource forms save a canonical case and publish only after server-side validation", async ({
    page,
}, testInfo) => {
    test.setTimeout(180_000);
    const session = await signInAdministrator(page);
    const workspace = await createWorkspace(page.request, session.headers, {
        key: `editor-browser-${randomUUID()}`,
        name: "Editor Browser",
    });
    const compiler = await managedCompiler(page, { workspaceId: workspace.workspaceId });
    await withCleanup(async () => {
        await page.goto("/resources/element-catalogs");
        await expect(page.getByRole("heading", { name: "Element catalog", exact: true })).toBeVisible();
        await chooseWorkspace(page, workspace.workspaceId);
        await expect(page.getByText("No data")).toBeVisible();
        await openResourceCreateForm(page, "ELEMENT_CATALOG");
        await resourceCreateForm(page).getByLabel("Key", { exact: true }).fill("catalog");
        const catalogName = "Browser catalog v2";
        await resourceCreateForm(page).getByLabel("Name", { exact: true }).fill(catalogName);
        await page.getByRole("button", { name: "Create resource" }).click();
        await acknowledgeOperation(page, "Resource created");
        await expect(page.getByRole("main").getByRole("heading", { name: catalogName, level: 1 })).toBeVisible();
        await page.getByRole("button", { name: "Save draft" }).click();
        await acknowledgeOperation(page, "Saved");
        const catalog = await compiler.publish();
        const history = `/api/v1/workspaces/${workspace.workspaceId}/resources/${catalog.resourceId}/versions`;
        const first = await (await page.request.get(history)).json();
        expect(first).toMatchObject({ page: 1, size: 25, total: 1, items: [{ id: catalog.id }] });
        for (const q of [catalog.id.toUpperCase(), catalog.id.slice(-12), " V1 ", "1"]) {
            const response = await page.request.get(history, { params: { q, page: 1, size: 1 } });
            expect(response.status()).toBe(200);
            expect(await response.json()).toMatchObject({ total: 1, items: [{ id: catalog.id }] });
        }
        const beyond = await page.request.get(history, { params: { q: "v1", page: 2, size: 1 } });
        expect(await beyond.json()).toMatchObject({ page: 2, total: 1, items: [] });
        for (const q of ["%", "_", "版".repeat(254)]) {
            const response = await page.request.get(history, { params: { q } });
            expect(await response.json()).toMatchObject({ total: 0, items: [] });
        }
        for (const query of ["?q=v1&q=v1", `?q=${"z".repeat(255)}`, "?unknown=1", `/${catalog.id}?q=v1`]) {
            expect((await page.request.get(history + query)).status()).toBe(422);
        }
        expect(await (await page.request.get(history)).json()).toEqual(first);
        const options = `/api/v1/workspaces/${workspace.workspaceId}/resource-version-options`;
        // The workspace picker still finds a resource by name even before it has a second revision.
        expect(await (await page.request.get(options, { params: { q: "v2" } })).json()).toMatchObject({
            total: 1,
            items: [{ id: catalog.id, resourceName: catalogName }],
        });
        const metadataResponse = await page.request.get(
            `/api/v1/workspaces/${workspace.workspaceId}/resources/${catalog.resourceId}/versions/${catalog.id}` +
                `/compiled-source`,
        );
        expect(metadataResponse.status()).toBe(200);
        const metadata = await metadataResponse.json();
        expect(metadata.files.length).toBeGreaterThan(0);
        const file = metadata.files.find((f: { path: string }) => f.path === "source/context.js");
        const sourceBase =
            `/api/v1/workspaces/${workspace.workspaceId}/resources/${catalog.resourceId}/versions/` +
            `${catalog.id}/compiled-source`;
        const exactResponse = await page.request.get(sourceBase, {
            params: { path: file.path },
        });
        expect(exactResponse.status()).toBe(200);
        const exact = await exactResponse.body();
        expect(exact.length).toBe(file.sizeBytes);
        expect(createHash("sha256").update(exact).digest("hex")).toBe(file.sha256);
        expect(exactResponse.headers()["content-type"]).toContain("text/plain");
        expect(exactResponse.headers()["x-content-type-options"]).toBe("nosniff");
        for (const path of ["package.json", "../../secrets", "trace.zip", "source/asset-snapshot.json"])
            expect((await page.request.get(sourceBase, { params: { path } })).status()).toBe(404);

        await page.getByRole("tab", { name: "Versions", exact: true }).click();
        const baseVersion = page.getByRole("combobox", { name: "Base version", exact: true });
        await baseVersion.click();
        for (const q of ["v2", "V1"]) {
            const read = page.waitForResponse((r) => {
                const url = new URL(r.url());
                return (
                    url.pathname.endsWith("/resource-version-options") &&
                    url.searchParams.get("resourceId") === catalog.resourceId &&
                    url.searchParams.get("q") === q
                );
            });
            await baseVersion.fill(q);
            const matches = await read;
            expect(matches.status()).toBe(200);
            expect(await matches.json()).toMatchObject(
                q === "v2" ? { total: 0, items: [] } : { total: 1, items: [{ id: catalog.id }] },
            );
        }
        await page.getByRole("option", { name: /^v1\b/ }).click();
        await expect(baseVersion).toHaveValue(`v1 ${catalog.id.slice(-12)}`);
        await page.getByRole("tab", { name: "Actual generated JavaScript (read only)", exact: true }).click();
        const retainedFile = page.getByRole("table", { name: "Retained file", exact: true });
        await retainedFile
            .getByRole("row")
            .filter({ hasText: file.path })
            .getByRole("button", { name: "View source", exact: true })
            .click();
        const sourceSheet = page.getByRole("dialog", { name: "View source", exact: true });
        await expect(sourceSheet.locator(".vq-monaco")).toBeVisible();
        await sourceSheet.getByRole("button", { name: "Close", exact: true }).click();
        await closeResourceEditor(page);
        await openResourceCreateForm(page, "CASE");
        await resourceCreateForm(page).getByLabel("Key", { exact: true }).fill("smoke");
        await resourceCreateForm(page).getByLabel("Name", { exact: true }).fill("Smoke case");
        await page.getByRole("button", { name: "Create resource" }).click();
        await acknowledgeOperation(page, "Resource created");
        const catalogVersion = page.getByRole("combobox", { name: "Catalog version", exact: true });
        await expect(catalogVersion).toBeVisible();
        await selectResourceOption(catalogVersion, `${catalogName} · v${catalog.versionNo}`);
        await page.getByRole("button", { name: "Edit step open", exact: true }).click();
        const assertion = await newStepItem(page, "After assertions");
        await expect(assertion.getByRole("combobox", { name: "Assertion type", exact: true })).toContainText("ui");
        await saveStepDialog(page);
        await saveStepDialog(page);
        await page.getByRole("button", { name: "Save draft" }).click();
        await acknowledgeOperation(page, "Saved");
        expect(await page.locator('ul[role="alert"]').count()).toBe(0);
        const version = await compiler.publish();
        const repeatWrites: string[] = [];
        page.on("request", (request) => {
            if (request.method() === "POST" && /\/(validate|publish)$/u.test(request.url()))
                repeatWrites.push(request.url());
        });
        await page.getByRole("button", { name: "Publish version", exact: true }).click();
        await acknowledgeOperation(page, "This draft already has a published version");
        expect(repeatWrites).toEqual([]);
        const files = await (
            await page.request.get(
                `/api/v1/workspaces/${workspace.workspaceId}/resources/${version.resourceId}/versions/${version.id}` +
                    `/compiled-source`,
            )
        ).json();
        const generated = files.files.find((f: { path: string }) => f.path.startsWith("cases/"));
        await page.getByRole("tab", { name: "Versions", exact: true }).click();
        await page.getByRole("tab", { name: "Actual generated JavaScript (read only)", exact: true }).click();
        const retainedCase = retainedFile.getByRole("row").filter({ hasText: generated.path });
        await expect(retainedCase).toContainText(generated.sha256);
        await retainedCase.getByRole("button", { name: "View source", exact: true }).click();
        await expect(
            page.getByRole("dialog", { name: "View source", exact: true }).locator(".vq-monaco"),
        ).toContainText("registerCase");
        await page.setViewportSize({ width: 1280, height: 1000 });
        await page.screenshot({
            path: testInfo.outputPath("editor-1280.png"),
            fullPage: true,
        });
    }, compiler.close);
});

test("environment manager creates immutable auth and credential versions without echoing secrets", async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1280, height: 900 });
    const alpha = await editorScope(page, `identity-immutable-${randomUUID()}`);
    await page.goto("/workspaces?tab=auth-credentials");
    await chooseWorkspace(page, alpha.workspaceId);
    const manager = page.getByRole("tabpanel", { name: "Authentication and credentials", exact: true });
    await expect(manager).toBeVisible();
    await expect(manager.getByRole("heading", { name: "Authentication and credentials", exact: true })).toHaveCount(0);
    const sections = manager.getByRole("tablist", { name: "Authentication and credentials sections" });
    const adapterTab = sections.getByRole("tab", { name: "Authentication adapters" });
    const credentialTab = sections.getByRole("tab", { name: "Credential versions" });
    const adapterPanel = page.getByRole("tabpanel", { name: "Authentication adapters" });
    const credentialPanel = page.getByRole("tabpanel", { name: "Credential versions" });
    await expect(sections).toHaveAttribute("aria-orientation", "horizontal");
    await expect(adapterTab).toHaveAttribute("aria-selected", "true");
    await expect(adapterPanel).toBeVisible();
    await expect(credentialPanel).toHaveCount(0);
    const authType = page.getByRole("combobox", { name: "Type", exact: true });
    await expect(authType).toHaveAccessibleDescription(
        "Choose HTTP_BEARER for bearer tokens, HTTP_SESSION for a login API, or BROWSER_SSO for browser sign-in.",
    );
    const identityPath = page.getByRole("textbox", { name: "Identity path", exact: true });
    await expect(identityPath).toHaveAccessibleDescription(
        "GET path for the current identity. Start with /, for example /me.",
    );
    await identityPath.fill("/me");
    const identityFieldPath = page.getByRole("textbox", { name: "Identity field path", exact: true });
    await expect(identityFieldPath).toHaveAccessibleDescription(
        "For example, enter /user/id to read user.id from the response JSON. The value must be a string.",
    );
    await identityFieldPath.fill("/user/id");
    await page.getByRole("button", { name: "Create adapter version" }).click();
    const result = page.getByRole("dialog", { name: "Operation succeeded", exact: true });
    const acknowledge = result.getByRole("button", { name: "OK", exact: true });
    await expect(result).toContainText("Adapter created:");
    await acknowledge.click();
    const adapterTable = adapterPanel.getByRole("table", { name: "Authentication adapter versions" });
    await expect(adapterTable.getByRole("columnheader", { name: "Identity field path" })).toBeVisible();
    const adapterSummary = adapterTable.getByRole("row").filter({ hasText: "HTTP_BEARER" });
    await expect(adapterSummary.getByRole("cell", { name: "/user/id", exact: true })).toBeVisible();
    await expect(adapterSummary.getByRole("button", { name: "Details" })).toHaveCount(0);
    const revoke = adapterSummary.getByRole("button", { name: "Revoke", exact: true });
    const confirmation = page.getByRole("dialog", { name: "Revoke adapter version", exact: true });
    const cancel = confirmation.getByRole("button", { name: "Cancel", exact: true });
    const revocations: string[] = [];
    const revokePrefix = `/api/v1/workspaces/${alpha.workspaceId}/auth-adapters/`;
    page.on("request", (request) => {
        const { pathname } = new URL(request.url());
        if (request.method() === "POST" && pathname.startsWith(revokePrefix) && pathname.endsWith("/revoke"))
            revocations.push(pathname);
    });
    await revoke.click();
    await expect(confirmation).toBeVisible();
    await expect(confirmation).toBeFocused();
    await cancel.click();
    await expect(confirmation).toHaveCount(0);
    await expect(revoke).toBeFocused();
    await expect(adapterSummary.getByRole("cell", { name: "Active", exact: true })).toBeVisible();
    expect(revocations).toHaveLength(0);
    await revoke.click();
    await confirmation.getByRole("button", { name: "Revoke", exact: true }).click();
    await expect(confirmation).toHaveCount(0);
    await expect(result).toContainText("Adapter version revoked");
    await acknowledge.click();
    await expect(adapterSummary.getByRole("cell", { name: "Revoked", exact: true })).toBeVisible();
    expect(revocations).toHaveLength(1);
    await adapterTab.press("ArrowRight");
    await expect(credentialTab).toBeFocused();
    await expect(adapterTab).toHaveAttribute("aria-selected", "true");
    await credentialTab.press("Home");
    await expect(adapterTab).toBeFocused();
    await adapterTab.press("End");
    await expect(credentialTab).toBeFocused();
    await credentialTab.press("Enter");
    await expect(credentialPanel).toBeVisible();
    await expect(adapterPanel).toHaveCount(0);
    const operation = credentialPanel.getByRole("combobox", { name: "Operation", exact: true });
    const newRef = credentialPanel.getByRole("textbox", { name: "Secret ref", exact: true });
    const existingRef = credentialPanel.getByRole("combobox", { name: "Secret ref", exact: true });
    const saveCredential = credentialPanel.getByRole("button", { name: "Save credential version" });
    const identities = credentialPanel.getByRole("textbox", { name: "Allowed identities", exact: true });
    const operationHint =
        "Choose Create reference to save the first version under a new key. " +
        "Choose New version to add a version under an existing key.";
    await expect(operation).toHaveAccessibleDescription(operationHint);
    await expect(credentialPanel.getByText(operationHint, { exact: true })).toBeVisible();
    const identitiesHint =
        "Separate identity IDs with an ASCII comma (,). In the employee Demo, GET /me returns " +
        '{"id":"editor"}. With identity field path /id, enter editor. For multiple IDs, enter editor, reviewer.';
    await expect(newRef).toHaveAccessibleDescription(
        "Start with an ASCII letter or underscore. Remaining characters can be ASCII letters, digits, _ or -. " +
            "Use at most 160 characters and a unique key in this Workspace, for example browser_login.",
    );
    await expect(identities).toHaveJSProperty("type", "text");
    await expect(identities).toHaveAccessibleDescription(identitiesHint);
    const token = credentialPanel.getByLabel("Bearer token");
    const tokenExample = "Enter your actual test token. The sample demo_token_example_123 is for illustration.";
    await expect(token).toHaveAccessibleName("Bearer token");
    await expect(token).toHaveAccessibleDescription(tokenExample);
    await expect(credentialPanel.getByText(tokenExample, { exact: true })).toBeVisible();
    await expect(token).toHaveValue("");
    await expect(token).toHaveAttribute("type", "password");
    const credentialType = credentialPanel.getByRole("combobox", { name: "Credential type", exact: true });
    const credentialTypeHint =
        "Choose HTTP_BEARER for a Bearer token. " +
        "Choose HTTP_SESSION for a username and password, including BROWSER_SSO.";
    await expect(credentialType).toHaveCSS("border-radius", "8px");
    await expect(credentialType).toContainText("HTTP_BEARER");
    await expect(credentialType).toHaveAccessibleDescription(credentialTypeHint);
    await expect(credentialPanel.getByText(credentialTypeHint, { exact: true })).toBeVisible();
    const [bearerType, bearerToken] = await Promise.all([credentialType.boundingBox(), token.boundingBox()]);
    if (!bearerType || !bearerToken) throw new Error("Expected Bearer controls to be visible");
    expect(Math.abs(bearerToken.y - bearerType.y)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(bearerToken.width - bearerType.width)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(bearerToken.height - bearerType.height)).toBeLessThanOrEqual(0.5);
    await token.fill("test-only-switch-value");
    await credentialType.click();
    const credentialChoices = page.getByRole("listbox");
    await expect(credentialChoices).toHaveCSS("border-radius", "16px");
    await credentialChoices.getByRole("option", { name: "HTTP_SESSION", exact: true }).click();
    await expect(token).toHaveCount(0);
    await expect(credentialType).toHaveAccessibleDescription(credentialTypeHint);
    const username = credentialPanel.getByRole("textbox", { name: "Username", exact: true });
    const password = credentialPanel.getByLabel("Password");
    const usernameExample = "Enter the username for your test account. The sample employee.demo is for illustration.";
    const passwordExample =
        "Enter the password for your test account. The sample Demo-only-password-2026! is for illustration.";
    await expect(username).toHaveAccessibleDescription(usernameExample);
    await expect(credentialPanel.getByText(usernameExample, { exact: true })).toBeVisible();
    await expect(password).toHaveAccessibleName("Password");
    await expect(password).toHaveAccessibleDescription(passwordExample);
    await expect(credentialPanel.getByText(passwordExample, { exact: true })).toBeVisible();
    await expect(username).toHaveValue("");
    await expect(password).toHaveValue("");
    await expect(password).toHaveAttribute("type", "password");
    const [sessionType, sessionUser, sessionPassword] = await Promise.all([
        credentialType.boundingBox(),
        username.boundingBox(),
        password.boundingBox(),
    ]);
    if (!sessionType || !sessionUser || !sessionPassword)
        throw new Error("Expected three session controls to be visible");
    expect(sessionType.x).toBeLessThan(sessionUser.x);
    expect(sessionUser.x).toBeLessThan(sessionPassword.x);
    for (const control of [sessionUser, sessionPassword]) {
        expect(Math.abs(control.y - sessionType.y)).toBeLessThanOrEqual(0.5);
        expect(Math.abs(control.width - sessionType.width)).toBeLessThanOrEqual(0.5);
        expect(Math.abs(control.height - sessionType.height)).toBeLessThanOrEqual(0.5);
    }
    expect(Math.abs(bearerToken.x + bearerToken.width - sessionPassword.x - sessionPassword.width)).toBeLessThanOrEqual(
        0.5,
    );
    await credentialType.click();
    await credentialChoices.getByRole("option", { name: "HTTP_BEARER", exact: true }).click();
    await expect(token).toHaveValue("");
    await expect(operation).toHaveCSS("border-radius", "8px");
    await expectCredentialTargetHalves(operation, newRef);
    await chooseCredentialOperation(page, "New version");
    await expect(existingRef).toBeEnabled();
    await expect(operation).toHaveAccessibleDescription(operationHint);
    await expect(credentialPanel.getByText(rotationReferenceHint, { exact: true })).toBeVisible();
    await expect(existingRef).toHaveAccessibleDescription(rotationReferenceHint);
    await expect(existingRef).not.toHaveAccessibleDescription(/Start with an ASCII/);
    await expect(identities).toHaveAccessibleDescription(identitiesHint);
    await existingRef.click();
    await expect(page.getByText("No existing credential references.", { exact: true })).toBeVisible();
    await existingRef.press("Escape");
    await expect(saveCredential).toBeDisabled();
    await expect(existingRef.locator("..")).toHaveCSS("border-radius", "8px");
    await expectCredentialTargetHalves(operation, existingRef.locator(".."));
    await chooseCredentialOperation(page, "Create reference");
    const credentialKey = "browser_business_" + "a".repeat(143);
    await newRef.fill(credentialKey);
    await page.getByLabel("Allowed identities").fill("reader");
    await page.getByLabel("Bearer token").fill("browser-secret-only-once");
    await saveCredential.click();
    await expect(result).toContainText("Credential saved:");
    await acknowledge.click();
    const credentialTable = credentialPanel.getByRole("table", { name: "Credential version list", exact: true });
    const credentialCells = credentialTable.getByRole("cell", { name: credentialKey, exact: true });
    await expect(credentialCells).toHaveCount(1);
    await expect(page.getByLabel("Bearer token")).toHaveValue("");
    await expect(page.locator("body")).not.toContainText("browser-secret-only-once");
    await newRef.fill("future_reference");
    await chooseCredentialOperation(page, "New version");
    await expect(newRef).toHaveCount(0);
    await expect(existingRef).toHaveValue("Select an existing reference");
    await expect(existingRef).toHaveAccessibleDescription(rotationReferenceHint);
    await expect(saveCredential).toBeDisabled();
    await existingRef.click();
    await page.getByRole("option", { name: credentialKey, exact: true }).click();
    await chooseCredentialOperation(page, "Create reference");
    await expect(newRef).toHaveValue("future_reference");
    await chooseCredentialOperation(page, "New version");
    await expect(existingRef).toHaveValue(credentialKey);
    await identities.fill(" reader, , auditor ");
    await page.getByLabel("Bearer token").fill("browser-rotated-only-once");
    const rotationPath = `/api/v1/workspaces/${alpha.workspaceId}/credentials/${credentialKey}/versions`;
    const rotated = page.waitForResponse(
        (response) => new URL(response.url()).pathname === rotationPath && response.request().method() === "POST",
    );
    await saveCredential.click();
    const rotation = await rotated;
    expect(rotation.status()).toBe(201);
    const rotationVersion = await rotation.json();
    expect(rotationVersion.allowedIdentityIds).toEqual(["reader", "auditor"]);
    await expect(result).toContainText(`Credential saved: ${rotationVersion.versionId}`);
    await acknowledge.click();
    await expect(credentialCells).toHaveCount(2);
    await expect(page.getByLabel("Bearer token")).toHaveValue("");
    await expect(page.locator("body")).not.toContainText("browser-rotated-only-once");
    const rotationRow = credentialTable.getByRole("row").filter({
        has: page.getByRole("cell", { name: rotationVersion.versionId.slice(-12), exact: true }),
    });
    const siblingRow = credentialTable.getByRole("row").filter({
        has: page.getByRole("cell", { name: credentialKey, exact: true }),
        hasNot: page.getByRole("cell", { name: rotationVersion.versionId.slice(-12), exact: true }),
    });
    await expect(rotationRow.getByRole("cell", { name: "reader, auditor", exact: true })).toBeVisible();
    const credentialRevoke = rotationRow.getByRole("button", { name: "Revoke", exact: true });
    const credentialConfirmation = page.getByRole("dialog", { name: "Revoke credential version", exact: true });
    const cancelCredentialRevoke = credentialConfirmation.getByRole("button", { name: "Cancel", exact: true });
    const credentialRevocations: string[] = [];
    const credentialRevokePrefix = `/api/v1/workspaces/${alpha.workspaceId}/credentials/`;
    page.on("request", (request) => {
        const { pathname } = new URL(request.url());
        if (request.method() === "POST" && pathname.startsWith(credentialRevokePrefix) && pathname.endsWith("/revoke"))
            credentialRevocations.push(pathname);
    });
    const credentialDetailsButton = rotationRow.getByRole("button", { name: /Credential details for/ });
    const credentialDetails = page.getByRole("dialog", { name: "Credential version details", exact: true });
    await credentialDetailsButton.click();
    await expect(credentialDetails.getByText(credentialKey, { exact: true })).toBeVisible();
    const detailVersion = credentialDetails.getByText(rotationVersion.versionId, { exact: true });
    await expect(detailVersion).toBeVisible();
    expect(
        await detailVersion.evaluate((element) => {
            const text = document.createRange();
            text.selectNodeContents(element);
            return text.getClientRects().length;
        }),
    ).toBe(1);
    await expect(credentialDetails.getByText("reader, auditor", { exact: true })).toBeVisible();
    await expect(credentialDetails.getByText("Active", { exact: true })).toBeVisible();
    await expect(credentialDetails.locator("time")).toHaveAttribute("datetime", rotationVersion.createdAt);
    await expect(credentialDetails).not.toContainText(/browser-(secret|rotated)-only-once/);
    expect(await credentialDetails.evaluate((dialog) => dialog.scrollWidth <= dialog.clientWidth)).toBe(true);
    await expect(credentialDetails).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(credentialDetails).toHaveCount(0);
    await expect(credentialDetailsButton).toBeFocused();
    expect(credentialRevocations).toEqual([]);
    await credentialRevoke.click();
    await expect(credentialConfirmation).not.toContainText(credentialKey);
    await expect(credentialConfirmation).not.toContainText(rotationVersion.versionId);
    await expect(credentialConfirmation).toContainText("After revocation, the Runtime can no longer use this version.");
    expect(await credentialConfirmation.evaluate((dialog) => dialog.scrollWidth <= dialog.clientWidth)).toBe(true);
    await expect(credentialConfirmation).toBeFocused();
    await cancelCredentialRevoke.click();
    await expect(credentialConfirmation).toHaveCount(0);
    await expect(credentialRevoke).toBeFocused();
    await expect(rotationRow.getByRole("cell", { name: "Active", exact: true })).toBeVisible();
    expect(credentialRevocations).toEqual([]);
    await credentialRevoke.click();
    await cancelCredentialRevoke.press("Escape");
    await expect(credentialConfirmation).toHaveCount(0);
    await expect(credentialRevoke).toBeFocused();
    expect(credentialRevocations).toEqual([]);
    await credentialRevoke.click();
    await credentialConfirmation.getByRole("button", { name: "Revoke", exact: true }).click();
    await expect(credentialConfirmation).toHaveCount(0);
    await expect(result).toContainText("Credential version revoked");
    await acknowledge.click();
    await expect(rotationRow.getByRole("cell", { name: "Revoked", exact: true })).toBeVisible();
    await expect(credentialRevoke).toBeDisabled();
    await expect(rotationRow).toBeFocused();
    await expect(siblingRow.getByRole("cell", { name: "Active", exact: true })).toBeVisible();
    expect(credentialRevocations).toEqual([
        `${credentialRevokePrefix}${credentialKey}/versions/${rotationVersion.versionId}/revoke`,
    ]);
    await credentialDetailsButton.click();
    await expect(credentialDetails.getByText("Revoked", { exact: true })).toBeVisible();
    await credentialDetails.getByRole("button", { name: "Close", exact: true }).click();
    await expect(credentialDetailsButton).toBeFocused();
});

/**
 * Replay mounting and effect cleanup in a real browser; the next rotation read must use the new signal, and a
 * canceled old controller must not block subsequent workspace requests.
 */
test("credential reference lookup survives React effect replay", async ({ page }) => {
    const { workspaceId, headers } = await editorScope(page, `rotation-replay-${randomUUID()}`);
    const response = await page.request.post(`/api/v1/workspaces/${workspaceId}/credentials`, {
        headers,
        data: { secretRef: "replay_example", value: { token: "strict-test-only" }, allowedIdentityIds: ["editor"] },
    });
    expect(response.status()).toBe(201);
    await page.goto(`/tests/identity-strict-fixture.html?workspaceId=${workspaceId}`);
    await page.getByRole("tab", { name: "Credential versions", exact: true }).click();
    await chooseCredentialOperation(page, "New version");
    const existing = page.getByRole("combobox", { name: "Secret ref", exact: true });
    await expect(existing).toBeEnabled();
    await expect(page.getByText("signal is aborted without reason", { exact: true })).toHaveCount(0);
    await existing.click();
    await expect(page.getByRole("option", { name: "replay_example", exact: true })).toBeVisible();
});

/**
 * The two real workspaces' credential lists contain different rows; the first list spans pages and contains
 * duplicate versions, and the rotation dropdown can only read the current workspace's unique reference.
 */
test("credential rotation lists distinct current Workspace references across all pages", async ({ page }) => {
    const { workspaceId, headers } = await editorScope(page, `rotation-list-${randomUUID()}`);
    const peer = await createWorkspace(page.request, headers, {
        key: `rotation-peer-${randomUUID()}`,
        name: "Credential rotation peer",
    });
    const peerId: string = peer.workspaceId;
    const path = `/api/v1/workspaces/${workspaceId}/credentials`;
    const data = { value: { token: "rotation-list-test-only" }, allowedIdentityIds: ["reader"] };
    const longIdentity = `test_identity_${"w".repeat(86)}`;
    for (let index = 0; index < 26; index++) {
        const result = await page.request.post(path, {
            headers,
            data: {
                ...data,
                secretRef: `test_ref_${index}`,
                allowedIdentityIds: index === 0 ? [longIdentity] : data.allowedIdentityIds,
            },
        });
        expect(result.status()).toBe(201);
    }
    expect((await page.request.post(`${path}/test_ref_1/versions`, { headers, data })).status()).toBe(201);
    const peerCredential = await page.request.post(`/api/v1/workspaces/${peerId}/credentials`, {
        headers,
        data: { ...data, secretRef: "peer_only_ref" },
    });
    expect(peerCredential.status()).toBe(201);
    const firstPage = await (await page.request.get(path)).json();
    expect(firstPage.items).toHaveLength(25);
    expect(firstPage.totalPages).toBe(2);

    const credentialsRequests: boolean[] = [];
    page.on("request", (request) => {
        const url = new URL(request.url());
        if (request.method() === "GET" && url.pathname === path)
            credentialsRequests.push(url.searchParams.get("distinctRef") === "true");
    });
    await page.route(
        (url) => url.pathname === path && url.searchParams.get("distinctRef") === "true",
        (route) => route.abort(),
        { times: 1 },
    );
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`/workspaces?tab=auth-credentials&workspaceId=${workspaceId}`);
    const credentialTab = page.getByRole("tab", { name: "Credential versions", exact: true });
    const panel = page.getByRole("tabpanel", { name: "Credential versions", exact: true });
    const table = panel.getByRole("table", { name: "Credential version list", exact: true });
    const existingRef = panel.getByRole("combobox", { name: "Secret ref", exact: true });
    const choices = page.getByRole("listbox").getByRole("option");
    await credentialTab.click();
    await chooseCredentialOperation(page, "New version");
    await expect(panel.getByRole("textbox", { name: "Secret ref", exact: true })).toHaveCount(0);
    await existingRef.click();
    const retry = page.getByRole("alert").getByRole("button", { name: "Retry", exact: true });
    await expect(retry).toBeVisible();
    await expect(panel.getByText(rotationReferenceHint, { exact: true })).toBeVisible();
    await expect(existingRef).toHaveAccessibleDescription(rotationReferenceHint);
    await expect(panel.getByRole("button", { name: "Save credential version" })).toBeDisabled();
    await retry.click();
    await expect(choices).toHaveCount(26);
    await existingRef.press("Escape");
    await expect(table.getByRole("row")).toHaveCount(11);
    const search = panel.getByRole("searchbox", { name: "Search credential versions" });
    await search.fill(longIdentity);
    await expect(table.getByRole("cell", { name: longIdentity, exact: true })).toHaveCSS("white-space", "nowrap");
    await expect(table.getByRole("row")).toHaveCount(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1280);
    const scrollArea = table.locator("..");
    expect(await scrollArea.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
    const revoke = table.getByRole("button", { name: "Revoke", exact: true });
    await expect(revoke).toBeInViewport();
    await existingRef.click();
    await expect(choices).toHaveCount(26);
    await expect(choices.filter({ hasText: /^test_ref_1$/ })).toHaveCount(1);
    await expect(choices.filter({ hasText: "peer_only_ref" })).toHaveCount(0);
    await choices.filter({ hasText: /^test_ref_1$/ }).click();
    expect(credentialsRequests.filter(Boolean).length).toBeGreaterThanOrEqual(2);
    expect(credentialsRequests).toContain(false);
    await page.goto(`/workspaces?tab=auth-credentials&workspaceId=${peerId}`);
    await credentialTab.click();
    await chooseCredentialOperation(page, "New version");
    await expect(search).toHaveValue("");
    await expect(existingRef).toHaveValue("Select an existing reference");
    await expect(table.getByRole("cell", { name: "peer_only_ref", exact: true })).toBeVisible();
    await expect(table.getByRole("row")).toHaveCount(2);
    await existingRef.click();
    await expect(choices).toHaveText(["peer_only_ref"]);
});

/**
 * Save the browser authentication adapter through the real admin API, verifying that public form labels and
 * fixed paths are filled in, and switching back to HTTP mode hides dedicated fields.
 */
test("authentication settings create a browser login adapter version", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const { workspaceId } = await editorScope(page, `browser-login-adapter-${randomUUID()}`);
    await page.goto(`/workspaces?tab=auth-credentials&workspaceId=${workspaceId}`);
    const panel = page.getByRole("tabpanel", { name: "Authentication adapters", exact: true });
    const type = panel.getByRole("combobox", { name: "Type", exact: true });
    const entry = panel.getByRole("textbox", { name: "Protected entry path", exact: true });
    await expect(entry).toHaveCount(0);
    await type.click();
    await page.getByRole("option", { name: "BROWSER_SSO", exact: true }).click();
    const fields = [
        ["Protected entry path", "/employees"],
        ["IdP origin", "https://idp.login.test:8443"],
        ["IdP sign-in page path", "/login"],
        ["IdP form submission path", "/session"],
        ["Application callback path", "/login/callback"],
        ["Username field label", "Username"],
        ["Password field label", "Password"],
        ["Submit button name", "Sign in"],
        ["Identity path", "/me"],
    ] as const;
    for (const [label, value] of fields) {
        const input = panel.getByRole("textbox", { name: label, exact: true });
        await expect(input).toHaveAccessibleDescription(/\S/);
        await input.fill(value);
    }
    await expect(panel.getByRole("textbox", { name: "Login path", exact: true })).toHaveCount(0);
    const saved = page.waitForResponse((response) => {
        const path = `/api/v1/workspaces/${workspaceId}/auth-adapters`;
        return new URL(response.url()).pathname === path && response.request().method() === "POST";
    });
    await panel.getByRole("button", { name: "Create adapter version", exact: true }).click();
    expect((await saved).status()).toBe(201);
    const result = page.getByRole("dialog", { name: "Operation succeeded", exact: true });
    const acknowledge = result.getByRole("button", { name: "OK", exact: true });
    await expect(result).toContainText("Adapter created:");
    await acknowledge.click();
    const table = panel.getByRole("table", { name: "Authentication adapter versions" });
    const summary = table.getByRole("row").filter({ hasText: "BROWSER_SSO" });
    const detailButton = summary.getByRole("button", { name: "Details" });
    const details = page.getByRole("dialog", { name: "Authentication adapter details", exact: true });
    await detailButton.press("Enter");
    const idpOrigin = details.getByText("https://idp.login.test:8443", { exact: true });
    await expect(idpOrigin).toBeVisible();
    await expect(idpOrigin).toHaveCSS("font-size", "12px");
    await expect(details.getByRole("table").getByRole("row").first()).toBeVisible();
    await expect(details.getByText("/login/callback", { exact: true })).toBeVisible();
    await details.getByRole("button", { name: "Close", exact: true }).press("Escape");
    await expect(details).toHaveCount(0);
    await expect(detailButton).toBeFocused();
    await type.click();
    await page.getByRole("option", { name: "HTTP_SESSION", exact: true }).click();
    await expect(entry).toHaveCount(0);
    await expect(panel.getByRole("textbox", { name: "Login path", exact: true })).toBeVisible();
    await summary.getByRole("button", { name: "Revoke", exact: true }).click();
    const confirmation = page.getByRole("dialog", { name: "Revoke adapter version", exact: true });
    await confirmation.getByRole("button", { name: "Revoke", exact: true }).click();
    await expect(result).toContainText("Adapter version revoked");
    await acknowledge.click();
    await expect(summary.getByRole("cell", { name: "Revoked", exact: true })).toBeVisible();
    await detailButton.click();
    await expect(details.getByText("/login/callback", { exact: true })).toBeVisible();
});

/**
 * Create an adapter that spans beyond the default server page limit, then search for a version that exists
 * only on a later backend page, checking that local filtering covers the full result of real cursor reads.
 */
test("authentication adapter table search includes every server page", async ({ page }) => {
    const { workspaceId, headers } = await editorScope(page, `adapter-table-${randomUUID()}`);
    const path = `/api/v1/workspaces/${workspaceId}/auth-adapters`;
    for (let index = 0; index < 26; index++) {
        const response = await page.request.post(path, {
            headers,
            data: {
                configuration: { kind: "HTTP_BEARER", identityPath: `/identity-${index}`, identityPointer: "/id" },
            },
        });
        expect(response.status()).toBe(201);
    }
    const firstResponse = await page.request.get(path);
    expect(firstResponse.status()).toBe(200);
    const firstPage = await firstResponse.json();
    expect(firstPage.items).toHaveLength(25);
    expect(firstPage.totalPages).toBe(2);
    const finalResponse = await page.request.get(`${path}?page=2&size=25`);
    expect(finalResponse.status()).toBe(200);
    const finalPage = await finalResponse.json();
    expect(finalPage.items).toHaveLength(1);
    const versionId: string = finalPage.items[0].versionId;
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`/workspaces?tab=auth-credentials&workspaceId=${workspaceId}`);
    const table = page.getByRole("table", { name: "Authentication adapter versions" });
    await expect(table.getByRole("row")).toHaveCount(11);
    await expect(table.getByRole("cell", { name: versionId.slice(-12), exact: true })).toHaveCount(0);
    await page.getByRole("searchbox", { name: "Search adapter versions" }).fill(versionId);
    await expect(table.getByRole("row")).toHaveCount(2);
    await expect(table.getByRole("cell", { name: versionId.slice(-12), exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1280);
});

/**
 * Use the real identity manager and server credential submission to verify form lifecycle; unrelated
 * re-renders of the authentication type must preserve unsubmitted input. When the old space request has
 * committed but its response is not yet delivered, switch spaces; afterwards only the original space may
 * display the saved summary.
 */
test("identity manager retains scope across rerenders and late credential responses", async ({ page }) => {
    const alpha = await editorScope(page, `identity-lifetime-alpha-${randomUUID()}`);
    const betaResponse = await createWorkspace(page.request, alpha.headers, {
        key: `identity-lifetime-beta-${randomUUID()}`,
        name: "Identity lifetime Beta",
    });
    const betaId: string = betaResponse.workspaceId;
    await page.goto("/workspaces?tab=auth-credentials");
    const selector = workspacePicker(page);
    await chooseWorkspace(page, alpha.workspaceId);
    const manager = page.getByRole("tabpanel", { name: "Authentication and credentials", exact: true });
    await expect(manager).toBeVisible();
    const adapterTab = manager.getByRole("tab", { name: "Authentication adapters" });
    const credentialTab = manager.getByRole("tab", { name: "Credential versions" });
    const secretRef = "identity_late";
    const secret = "identity-lifetime-private-value";
    const identityDraft = "reader, auditor";
    await credentialTab.click();
    await page.getByLabel("Secret ref").fill(secretRef);
    await page.getByLabel("Allowed identities").fill(identityDraft);
    await page.getByLabel("Bearer token").fill(secret);
    await adapterTab.click();
    const authType = manager.getByRole("combobox", { name: "Type", exact: true });
    const loginPath = manager.getByRole("textbox", { name: "Login path", exact: true });
    const loginHint = "POST path that establishes a cookie session. Start with /, for example /login.";
    await expect(loginPath).toHaveCount(0);
    await expect(manager.getByText(loginHint, { exact: true })).toHaveCount(0);
    await expect(authType).toHaveCSS("border-radius", "8px");
    await authType.press("ArrowDown");
    const options = page.getByRole("listbox");
    await expect(options).toBeVisible();
    await expect(options).toHaveCSS("border-radius", "16px");
    const bearerOption = options.getByRole("option", { name: "HTTP_BEARER", exact: true });
    const sessionOption = options.getByRole("option", { name: "HTTP_SESSION", exact: true });
    await expect(bearerOption).toBeFocused();
    await expect(bearerOption).toHaveCSS("border-radius", "8px");
    await bearerOption.press("ArrowDown");
    await expect(sessionOption).toBeFocused();
    await sessionOption.press("Enter");
    await expect(authType).toContainText("HTTP_SESSION");
    await expect(loginPath).toHaveAccessibleDescription(loginHint);
    await loginPath.fill("/session/login");
    await manager.getByRole("button", { name: "Create adapter version", exact: true }).click();
    const result = page.getByRole("dialog", { name: "Operation succeeded", exact: true });
    await expect(result).toContainText("Adapter created:");
    await result.getByRole("button", { name: "OK", exact: true }).click();
    const adapterTable = manager.getByRole("table", { name: "Authentication adapter versions" });
    const sessionSummary = adapterTable.getByRole("row").filter({ hasText: "HTTP_SESSION" });
    await sessionSummary.getByRole("button", { name: "Details" }).click();
    const details = page.getByRole("dialog", { name: "Authentication adapter details", exact: true });
    await expect(details.getByText("/session/login", { exact: true })).toBeVisible();
    await details.getByRole("button", { name: "Close", exact: true }).click();
    await authType.click();
    await bearerOption.click();
    await expect(authType).toContainText("HTTP_BEARER");
    await expect(loginPath).toHaveCount(0);
    await expect(manager.getByText(loginHint, { exact: true })).toHaveCount(0);
    await credentialTab.click();
    await expect(page.getByLabel("Secret ref")).toHaveValue(secretRef);
    await expect(page.getByLabel("Allowed identities")).toHaveValue(identityDraft);
    await expect(page.getByLabel("Bearer token")).toHaveValue(secret);

    // Intercept only Alpha's same-origin credential creation request and wait for the real submission to
    // finish, holding the original response until the browser confirms the old request was canceled; on
    // release only dispose the response, never forging or resending success to an aborted Chromium request.
    const credentialUrl = new URL(`/api/v1/workspaces/${alpha.workspaceId}/credentials`, page.url()).href;
    const matches = (url: URL) => url.href === credentialUrl;
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
        release = resolve;
    });
    let committed!: (versionId: string) => void;
    const backendCommitted = new Promise<string>((resolve) => {
        committed = resolve;
    });
    let handler: Promise<void> | undefined;
    await page.route(matches, (route) => {
        if (route.request().method() !== "POST") return route.continue();
        handler = (async () => {
            const response = await route.fetch();
            try {
                expect(response.status()).toBe(201);
                const saved = await response.json();
                expect(saved.allowedIdentityIds).toEqual(["reader", "auditor"]);
                const versionId: string = saved.versionId;
                expect(versionId).toBeTruthy();
                committed(versionId);
                await released;
            } finally {
                await response.dispose();
            }
        })();
        return handler;
    });
    let versionId = "";
    try {
        const aborted = page.waitForEvent("requestfailed", {
            predicate: (request) => request.url() === credentialUrl && request.method() === "POST",
        });
        await page.getByRole("button", { name: "Save credential version" }).click();
        versionId = await backendCommitted;
        const progress = page.getByRole("dialog", { name: "Operation feedback", exact: true });
        await expect(progress).toContainText("Save credential version");
        await progress.getByRole("button", { name: "Close", exact: true }).click();
        await expect(progress).toBeHidden();
        await chooseWorkspace(page, betaId);
        expect((await aborted).failure()?.errorText).toContain("ERR_ABORTED");
    } finally {
        release();
        try {
            await handler;
        } finally {
            await page.unroute(matches);
        }
    }
    await expect(selector).toHaveAttribute("data-workspace-id", betaId);
    await expect(adapterTab).toHaveAttribute("aria-selected", "true");
    await credentialTab.click();
    const credentialTable = manager.getByRole("table", { name: "Credential version list", exact: true });
    await expect(credentialTable.getByRole("cell", { name: "No data", exact: true })).toBeVisible();
    await expect(manager).not.toContainText(versionId);
    await expect(result).toHaveCount(0);
    await expect(manager).not.toContainText(secret);
    await expect(page.getByLabel("Secret ref")).toHaveValue("");
    await expect(page.getByLabel("Allowed identities")).toHaveValue("");
    await expect(page.getByLabel("Bearer token")).toHaveValue("");
    await expect(page.getByRole("button", { name: "Save credential version" })).toBeEnabled();
    await chooseWorkspace(page, alpha.workspaceId);
    await credentialTab.click();
    const savedCredential = credentialTable.getByRole("row").filter({
        has: page.getByRole("cell", { name: versionId.slice(-12), exact: true }),
    });
    await expect(savedCredential.getByRole("cell", { name: secretRef, exact: true })).toBeVisible();
    await expect(savedCredential.getByRole("cell", { name: "reader, auditor", exact: true })).toBeVisible();
    await expect(page.getByLabel("Secret ref")).toHaveValue("");
    await expect(page.getByLabel("Allowed identities")).toHaveValue("");
    await expect(page.getByLabel("Bearer token")).toHaveValue("");
    await expect(result).toHaveCount(0);
    await expect(manager).not.toContainText(secret);
});

test("all eight kinds expose usable typed controls and preserve literal business values", async ({ page }) => {
    test.setTimeout(300_000);
    const scope = await editorScope(page, `editor-types-${randomUUID()}`);
    const compiler = await managedCompiler(page, scope);
    let pinnedId = "";
    let catalogLabel = "";
    await withCleanup(async () => {
        await createResource(page, "ELEMENT_CATALOG", "suite-catalog");
        await saveDraft(page);
        const catalog = await compiler.publish();
        catalogLabel = `suite-catalog · v${catalog.versionNo}`;
        await createResource(page, "CASE", "suite-case");
        await selectResourceOption(
            page.getByRole("combobox", { name: "Catalog version", exact: true }),
            `suite-catalog · v${catalog.versionNo}`,
        );
        await saveDraft(page);
        pinnedId = (await compiler.publish()).id;
    }, compiler.close);
    const kinds = [
        "CASE",
        "ELEMENT_CATALOG",
        "ASSERTION",
        "DATASET",
        "FLOW",
        "FIXTURE",
        "SUITE",
        "ENVIRONMENT",
    ] satisfies ResourceKind[];
    for (const kind of kinds) {
        await closeResourceEditor(page);
        await openResourceCreateForm(page, kind);
        await resourceCreateForm(page)
            .getByLabel("Key", { exact: true })
            .fill("typed_" + kind.toLowerCase());
        await resourceCreateForm(page)
            .getByLabel("Name", { exact: true })
            .fill("Typed " + kind);
        const response = page.waitForResponse((r) => r.url().endsWith("/resources") && r.request().method() === "POST");
        await page.getByRole("button", { name: "Create resource" }).click();
        const created = await response;
        expect(created.status(), await created.text()).toBe(201);
        await acknowledgeOperation(page, "Resource created");
        const datasetPage = kind === "DATASET";
        const heading = page.getByRole("main").getByRole("heading", { name: `Typed ${kind}`, exact: true, level: 1 });
        await expect(heading).toBeVisible();
        if (kind === "CASE") {
            await selectResourceOption(
                page.getByRole("combobox", { name: "Catalog version", exact: true }),
                catalogLabel,
            );
        }
        if (kind === "CASE" || kind === "FLOW") {
            await page.getByRole("button", { name: "Edit step open", exact: true }).click();
            await selectResourceOption(page.getByRole("combobox", { name: "Action", exact: true }), "Fill");
            if (kind === "CASE") {
                await selectResourceOption(page.getByRole("combobox", { name: "Element key", exact: true }), "name");
            } else {
                await page.getByRole("textbox", { name: "Target", exact: true }).fill("name");
            }
            await page.getByRole("textbox", { name: "Element value", exact: true }).fill("{{data.name}}");
            await newStepItem(page, "Observers");
            await selectResourceOption(page.getByLabel("Observer kind"), "dialog");
            await selectResourceOption(page.getByLabel("Dialog type"), "prompt");
            await selectResourceOption(page.getByLabel("Handling"), "accept");
            await page.getByLabel("Prompt text").fill("{{vars.answer}}");
            await selectResourceOption(page.getByLabel("Observer kind"), "newPage");
            await page.getByLabel("Captured page key").fill("detail");
            await saveStepDialog(page);
            const afterEditor = await newStepItem(page, "After assertions");
            const assertionPage = afterEditor.getByRole(kind === "FLOW" ? "textbox" : "combobox", {
                name: "Page (omit for original page)",
                exact: true,
            });
            if (kind === "FLOW") {
                await assertionPage.fill("detail");
                await expect(assertionPage).toHaveValue("detail");
            } else {
                await selectResourceOption(assertionPage, "detail");
                await expect(assertionPage.getByText("detail", { exact: true })).toBeVisible();
            }
            await selectResourceOption(afterEditor.getByLabel("Assertion type"), "eventually");
            await afterEditor.getByLabel("Read-only query path").fill("/status");
            await afterEditor.getByLabel("JSON Pointer (RFC6901)").fill("/ok");
            await saveStepDialog(page);
            // Event observers cannot provide a network response's body or request headers, so the source list
            // extraction must exclude such observers; here the real edit control verifies the source option,
            // preventing a non-executable reference from being saved into the case.
            const extraction = await newStepItem(page, "Extractions");
            const networkSource = extraction.getByRole("combobox", { name: "Network source", exact: true });
            const sources = page.waitForResponse((response) => {
                const url = new URL(response.url());
                return (
                    response.request().method() === "GET" &&
                    url.pathname.includes("/table-queries/") &&
                    url.searchParams.get("choiceField") === "sources" &&
                    !url.searchParams.has("exactChoice")
                );
            });
            await networkSource.click();
            const sourcePage = await sources;
            expect(sourcePage.status(), await sourcePage.text()).toBe(200);
            expect(new URL(sourcePage.url()).searchParams.get("stepIndex")).toBe("0");
            expect((await sourcePage.json()).items).toEqual([]);
            const sourceOptions = page.getByRole("listbox");
            await expect(sourceOptions.getByRole("option")).toHaveText(["response:observer"]);
            await expect(sourceOptions.getByRole("option", { name: "response:observer", exact: true })).toBeDisabled();
            await expect(sourceOptions.locator('[role="option"]:not([aria-disabled="true"])')).toHaveCount(0);
            await page.keyboard.press("Escape");
            await expect(networkSource).toBeFocused();
            await extraction.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
            await expect(extraction).toBeHidden();
            await page
                .getByRole("region", { name: "Observers", exact: true })
                .getByRole("button", { name: /^Edit / })
                .click();
            await selectResourceOption(page.getByLabel("Observer kind"), "download");
            await saveStepDialog(page);
            await saveStepDialog(page);
            await page.getByRole("button", { name: "Add step", exact: true }).click();
            const newStep = page.getByRole("dialog");
            await newStep.getByRole("textbox", { name: "Step ID", exact: true }).fill("last");
            await newStep.getByRole("button", { name: "Cancel", exact: true }).click();
            await expect(page.getByRole("button", { name: "Edit step last" })).toHaveCount(0);
        }
        if (kind === "ELEMENT_CATALOG") {
            await page.getByRole("button", { name: "Edit element", exact: true }).click();
            await selectResourceOption(page.getByRole("combobox", { name: "Locator", exact: true }), "Role");
            const roles = page.getByRole("combobox", { name: "ARIA role", exact: true });
            await selectResourceOption(roles, "Link");
            await expect(roles).toHaveValue("Link");
            await expect(roles).toHaveAttribute("aria-expanded", "false");
            await roles.fill("link");
            await expect(roles).toHaveAttribute("aria-expanded", "true");
            const matchingRoles = page.getByRole("listbox").getByRole("option");
            await expect(matchingRoles).toHaveText(["Link"]);
            await roles.press("Escape");
            await expect(roles).toHaveValue("Link");
            await page.getByRole("textbox", { name: "Accessible name", exact: true }).fill("保存");
            await page.getByRole("checkbox", { name: /^Exact(?:\s|$)/ }).check();
            await page.getByRole("button", { name: "Apply", exact: true }).click();
        }
        if (kind === "ASSERTION") {
            await page.getByRole("textbox", { name: "Parameter name", exact: true }).fill("expectedName");
            await page.getByRole("button", { name: "Add parameter", exact: true }).click();
            await page.getByRole("button", { name: /^Edit assertion_/ }).click();
            await selectResourceOption(page.getByRole("combobox", { name: "Operator", exact: true }), "textEquals");
            await page.getByRole("textbox", { name: "Expected", exact: true }).fill("{{data.expectedName}}");
            await selectResourceOption(
                page.getByRole("combobox", { name: "Assertion type", exact: true }),
                "responseField",
            );
            await page.getByLabel("Network source").fill("response:save");
            const expectedType = page.getByRole("combobox", {
                name: "Expected value Type",
                exact: true,
            });
            await selectResourceOption(expectedType, "Null");
            await expect(expectedType).toContainText("Null");
            await saveStepDialog(page);
        }
        if (kind === "DATASET") {
            await page.getByLabel("name", { exact: true }).fill("{{literal.notEvaluated()}}");
            await page.getByRole("button", { name: "Add row", exact: true }).click();
            const rowEditor = page.getByRole("dialog", { name: "Add row", exact: true });
            await rowEditor.getByRole("textbox", { name: "Row key", exact: true }).fill("second");
            await rowEditor.getByRole("textbox", { name: "name", exact: true }).fill("Second dataset row");
            await rowEditor.getByRole("button", { name: "Add row", exact: true }).click();
            const rows = page.getByRole("table", { name: "Dataset rows", exact: true });
            const rowKeys = rows.getByRole("textbox", { name: "Row key", exact: true });
            await expect(rowKeys).toHaveCount(2);
            await expect(rowKeys.last()).toHaveValue("second");
        }
        if (kind === "FIXTURE") {
            await selectResourceOption(page.getByLabel("Cleanup method"), "DELETE");
            await page.getByLabel("TTL seconds").fill("600");
            const schema = page.getByRole("table", { name: "Input schema", exact: true });
            await schema.getByRole("textbox", { name: "Input schema · Property", exact: true }).fill("field_1");
            await schema.getByRole("button", { name: "Add schema property · Input schema", exact: true }).click();
        }
        if (kind === "SUITE") {
            await page.getByRole("button", { name: "Add case", exact: true }).click();
            const dialog = page.getByRole("dialog", { name: "Add case", exact: true });
            await selectResourceOption(dialog.getByRole("combobox", { name: "Case", exact: true }), "suite-case");
            await selectResourceOption(dialog.getByRole("combobox", { name: "Case version", exact: true }), /^v1\b/);
            await selectResourceOption(dialog.getByRole("combobox", { name: "Browsers", exact: true }), "firefox");
            await dialog.getByRole("textbox", { name: "Role keys", exact: true }).fill("reader");
            await dialog.getByRole("button", { name: "Add case", exact: true }).click();
            await expect(dialog).toHaveCount(0);
        }
        if (kind === "ENVIRONMENT") {
            await page.getByLabel("Frontend URL").fill("https://example.com");
            await page.getByRole("button", { name: "Add Allowed origins" }).click();
            await page
                .getByRole("textbox", {
                    name: "Allowed origins 2",
                    exact: true,
                })
                .fill("https://example.com");
            await page.getByRole("button", { name: "Edit reader", exact: true }).click();
            await page.getByRole("button", { name: "Add Allowed identity IDs" }).click();
            await page
                .getByRole("textbox", {
                    name: "Allowed identity IDs 1",
                    exact: true,
                })
                .fill("reader");
            await saveStepDialog(page);
        }
        expect(await page.locator('ul[role="alert"]').count()).toBe(0);
        const saved = page.waitForResponse((r) => r.url().endsWith("/draft") && r.request().method() === "PUT");
        await page.getByRole("button", { name: "Save draft" }).click();
        const result = await saved;
        expect(result.status(), await result.text()).toBe(200);
        const document = (await result.json()).content.document;
        if (kind === "SUITE")
            expect(document.cases).toMatchObject([
                { versionId: pinnedId, roleKeys: ["reader"], browsers: expect.arrayContaining(["firefox"]) },
            ]);
        if (kind === "ENVIRONMENT") expect(document.roles[0].allowedIdentityIds).toEqual(["reader"]);
        if (kind === "DATASET")
            expect(document).toMatchObject({
                schemaVersion: "2.0",
                shape: "TABLE",
                source: {
                    kind: "STATIC",
                    rows: [
                        { key: "row_1", values: { name: "{{literal.notEvaluated()}}" } },
                        { key: "second", values: { name: "Second dataset row" } },
                    ],
                },
            });
        if (kind === "ELEMENT_CATALOG")
            expect(document.elements[0].locator).toEqual({
                by: "role",
                role: "link",
                name: "保存",
                exact: true,
            });
        if (kind === "CASE" || kind === "FLOW")
            expect(document.steps[0].observers[0]).toMatchObject({
                kind: "download",
            });
        await acknowledgeOperation(page, "Saved");
        const editorMode = "tab";
        await page
            .getByRole(editorMode, {
                name: datasetPage ? "Data (JSON)" : kind === "ELEMENT_CATALOG" ? "Elements (JSON)" : "Content (JSON)",
                exact: true,
            })
            .click();
        const editor = page.getByRole("article");
        await expect(editor.getByRole("textbox", { name: "JSON source", exact: true })).toBeVisible();
        await page
            .getByRole(editorMode, {
                name: datasetPage ? "Data (Form)" : kind === "ELEMENT_CATALOG" ? "Elements (Form)" : "Content (Form)",
                exact: true,
            })
            .click();
    }
});

test("JSON Apply is lossless, blocks unapplied writes, and revision recovery retains local edits", async ({ page }) => {
    test.setTimeout(60_000);
    const scopeSession = await signInAdministrator(page);
    const ownWorkspaceResponse = await createWorkspace(page.request, scopeSession.headers, {
        key: `editor-json-${randomUUID()}`,
        name: "JSON editor",
    });
    const ownWorkspace = ownWorkspaceResponse;
    await page.goto("/resources/datasets");
    await chooseWorkspace(page, ownWorkspace.workspaceId);
    await openResourceCreateForm(page, "ELEMENT_CATALOG");
    await resourceCreateForm(page).getByLabel("Key", { exact: true }).fill("conflict_catalog");
    await resourceCreateForm(page).getByLabel("Name", { exact: true }).fill("Conflict catalog");
    const creation = page.waitForResponse((r) => r.url().endsWith("/resources") && r.request().method() === "POST");
    await page.getByRole("button", { name: "Create resource" }).click();
    const resource = await (await creation).json();
    await acknowledgeOperation(page, "Resource created");
    await expect(page.getByRole("button", { name: "Edit element", exact: true })).toBeVisible();
    const source = {
        kind: "ELEMENT_CATALOG",
        document: {
            schemaVersion: "1.0",
            elements: [
                {
                    key: "literal",
                    locator: {
                        by: "role",
                        role: "button",
                        name: "{{data.label}}",
                        exact: false,
                    },
                    scope: "scope",
                    recordKey: "{{vars.record}}",
                },
                { key: "scope", locator: { by: "veriqId", value: "scope" } },
            ],
        },
    };
    await page.getByRole("tab", { name: "Elements (JSON)", exact: true }).click();
    const replaceJson = async (text: string) => {
        await replaceEditorJson(page, text);
    };
    await replaceJson(JSON.stringify(source, null, 2));
    await expect(page.getByText("Unapplied JSON changes")).toBeVisible();
    let writes = 0;
    const record = (request: import("@playwright/test").Request) => {
        if (request.method() === "PUT" && request.url().endsWith("/draft")) writes++;
    };
    page.on("request", record);
    await page.getByRole("button", { name: "Save draft" }).click();
    await acknowledgeOperation(
        page,
        "Unapplied JSON changes: apply or discard them before saving, validating or publishing",
        "failed",
    );
    expect(writes).toBe(0);
    await page.getByRole("button", { name: "Apply JSON" }).click();
    await acknowledgeOperation(page, "JSON applied to the draft editor");
    await expect(page.getByText("Unapplied JSON changes")).toHaveCount(0);
    await page.getByRole("tab", { name: "Elements (Form)", exact: true }).click();
    await page
        .getByRole("row")
        .filter({ has: page.getByRole("cell", { name: "literal", exact: true }) })
        .getByRole("button", { name: "Edit element", exact: true })
        .click();
    await expect(page.getByRole("textbox", { name: "Accessible name", exact: true })).toHaveValue("{{data.label}}");
    await expect(page.getByRole("checkbox", { name: /^Exact(?:\s|$)/ })).not.toBeChecked();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    const saving = page.waitForResponse((r) => r.request().method() === "PUT" && r.url().endsWith("/draft"));
    await page.getByRole("button", { name: "Save draft" }).click();
    const draft = await (await saving).json();
    expect(draft.content).toEqual(source);
    await acknowledgeOperation(page, "Saved");
    const session = await currentSession(page.request);
    const base = `/api/v1/workspaces/${resource.workspaceId}/resources/${resource.id}`;
    const changed = await page.request.put(base + "/draft", {
        headers: session.headers,
        data: {
            revision: draft.revision,
            content: {
                ...source,
                document: {
                    ...source.document,
                    elements: source.document.elements.map((e, i) => (i ? e : { ...e, recordKey: "remote" })),
                },
            },
        },
    });
    expect(changed.status()).toBe(200);
    const saveElement = page.getByRole("row").filter({ has: page.getByRole("cell", { name: "literal", exact: true }) });
    await expect(saveElement).toHaveCount(1);
    await saveElement.getByRole("button", { name: "Edit element", exact: true }).click();
    await page.getByRole("textbox", { name: "Record key", exact: true }).fill("local");
    await page.getByRole("button", { name: "Apply", exact: true }).click();
    await page.getByRole("button", { name: "Save draft" }).click();
    await acknowledgeOperation(page, "The content has changed", "failed");
    await expect(page.getByRole("heading", { name: "The remote draft changed" }).locator("..")).toBeVisible();
    const reloadRemote = page.getByRole("button", { name: "Reload remote draft" });
    await reloadRemote.press("Enter");
    const reloadConfirmation = page.getByRole("dialog", { name: "Reload remote draft" });
    await expect(reloadConfirmation).toContainText("Replace local content with the remote draft");
    await page.keyboard.press("Escape");
    await expect(reloadConfirmation).toHaveCount(0);
    await expect(reloadRemote).toBeFocused();
    await expect(saveElement.getByRole("cell", { name: "local", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Keep local content with remote revision" }).click();
    await expect(page.getByRole("button", { name: "Save draft", exact: true })).toBeFocused();
    await page.getByRole("button", { name: "Save draft" }).click();
    await acknowledgeOperation(page, "Saved");
    const retained = await (await page.request.get(base + "/draft")).json();
    expect(retained.content.document.elements[0].recordKey).toBe("local");
    expect(retained.revision).toBe(draft.revision + 2);
    page.off("request", record);
    const second = await createWorkspace(page.request, session.headers, {
        key: `editor-isolation-${randomUUID()}`,
        name: "Editor isolation",
    });
    await page.goto("/resources/element-catalogs");
    const secondWorkspace = second;
    await openWorkspaceMenu(page);
    await workspacePicker(page).fill(secondWorkspace.key);
    await expect(workspaceOption(page, secondWorkspace.workspaceId)).toHaveText("Editor isolation");
    await chooseWorkspace(page, ownWorkspace.workspaceId);
    await page.getByRole("link", { name: "Manage Conflict catalog (CONFLICT_CATALOG)", exact: true }).click();
    await page.getByRole("tab", { name: "Elements (JSON)", exact: true }).click();
    await replaceJson("{ invalid");
    await page.getByRole("button", { name: "Apply JSON" }).click();
    await acknowledgeOperation(page, /JSON/u, "failed");
    await closeResourceEditor(page);
    await chooseWorkspace(page, secondWorkspace.workspaceId);
    await expect(page.getByRole("article")).toHaveCount(0);
    await expect(page.getByText("Unapplied JSON changes")).toHaveCount(0);
    await expect(page.getByText("No data")).toBeVisible();
});

test("fixture binding picker exposes declared initial variables without future outputs", async ({ page }) => {
    const session = await signInAdministrator(page);
    const workspace = await createWorkspace(page.request, session.headers, {
        key: `editor-bindings-${randomUUID()}`,
        name: "Binding editor",
    });
    await page.goto("/resources/datasets");
    await chooseWorkspace(page, workspace.workspaceId);
    await openResourceCreateForm(page, "CASE");
    await resourceCreateForm(page).getByLabel("Key", { exact: true }).fill("bindings");
    await resourceCreateForm(page).getByLabel("Name", { exact: true }).fill("Binding source");
    await page.getByRole("button", { name: "Create resource" }).click();
    await acknowledgeOperation(page, "Resource created");
    await page
        .getByRole("heading", { name: "Initial variable declarations" })
        .locator("..")
        .getByLabel("Name")
        .fill("initialAnswer");
    await page.getByRole("button", { name: "Add Initial variable declarations" }).click();
    await page
        .getByRole("textbox", {
            name: "Fixture input bindings Field name",
            exact: true,
        })
        .fill("answer");
    await page
        .getByRole("row")
        .filter({
            has: page.getByRole("textbox", { name: "Fixture input bindings Field name", exact: true }),
        })
        .getByRole("button", { name: "Add field", exact: true })
        .click();
    const picker = page.getByRole("combobox", {
        name: "Fixture input bindings.answer",
        exact: true,
    });
    await expect(picker).toBeVisible();
    await picker.click();
    const bindings = page.getByRole("listbox");
    await expect(bindings.getByRole("option")).toHaveText(["{{vars.initialAnswer}}"]);
    await bindings.getByRole("option", { name: "{{vars.initialAnswer}}", exact: true }).click();
    await expect(picker).toHaveValue("{{vars.initialAnswer}}");
});

test("T11-R1 schema add/remove/add preserves existing property constraints", async ({ page }) => {
    await editorScope(page, `fix1-schema-${randomUUID()}`);
    await createResource(page, "FIXTURE", "schema-survivor");
    const section = page.getByRole("table", { name: "Input schema", exact: true });
    const addProperty = async (name: string) => {
        await section.getByRole("textbox", { name: "Input schema · Property", exact: true }).fill(name);
        await section.getByRole("button", { name: "Add schema property · Input schema", exact: true }).click();
    };
    await addProperty("field_1");
    await addProperty("field_2");
    await selectResourceOption(
        section.getByRole("combobox", { name: "Input schema · field_2 · Field type", exact: true }),
        "Integer",
    );
    const initial = await saveDraft(page);
    if (initial.content.kind !== "FIXTURE") throw new Error("Expected fixture");
    const surviving = {
        type: "integer",
        minimum: 7,
        maximum: 31,
        description: "Keep this contract",
    };
    await applyDocument(page, {
        ...initial.content,
        document: {
            ...initial.content.document,
            inputSchema: {
                type: "object",
                properties: { field_1: { type: "string" }, field_2: surviving },
                required: ["field_2"],
            },
        },
    });
    const first = section
        .getByRole("row")
        .filter({ has: page.getByRole("textbox", { name: "Input schema property field_1", exact: true }) });
    await first.getByRole("button", { name: /Remove/ }).click();
    await addProperty("field_3");
    const saved = await saveDraft(page);
    if (saved.content.kind !== "FIXTURE") throw new Error("Expected fixture");
    expect(saved.content.document.inputSchema).toMatchObject({
        type: "object",
        properties: { field_2: surviving },
        required: ["field_2"],
    });
    expect(Object.keys(saved.content.document.inputSchema.properties as object)).toHaveLength(2);
});

test("T11-R2 BEFORE and AFTER observer choices match actual compiler phases", async ({ page }) => {
    test.setTimeout(180_000);
    const scope = await editorScope(page, `fix1-phases-${randomUUID()}`);
    const compiler = await managedCompiler(page, scope);
    try {
        await createResource(page, "ELEMENT_CATALOG", "phase-catalog");
        await saveDraft(page);
        const catalog = await compiler.publish();
        await createResource(page, "CASE", "phase-case");
        await selectResourceOption(
            page.getByRole("combobox", { name: "Catalog version", exact: true }),
            `phase-catalog · v${catalog.versionNo}`,
        );
        await page.getByRole("button", { name: "Edit step open", exact: true }).click();
        await selectResourceOption(page.getByRole("combobox", { name: "Action", exact: true }), "API request");
        await page.getByRole("textbox", { name: "Origin-relative path", exact: true }).fill("/status");
        await newStepItem(page, "Observers");
        await page.getByLabel("Observer ID").fill("save");
        await page.getByLabel("Exact path").fill("/status");
        await saveStepDialog(page);
        const beforeEditor = await newStepItem(page, "Before assertions");
        const before = beforeEditor.getByLabel("Assertion type");
        await before.press("Enter");
        const types = page.getByRole("listbox");
        for (const name of ["httpStatus", "responseField", "requestCount"]) {
            await expect(types.getByRole("option", { name, exact: true })).toHaveCount(0);
        }
        await types.getByRole("option", { name: "url", exact: true }).click();
        await saveStepDialog(page);
        const afterEditor = await newStepItem(page, "After assertions");
        await selectResourceOption(afterEditor.getByLabel("Assertion type"), "httpStatus");
        const source = afterEditor.getByLabel("Network source");
        await source.press("Enter");
        const sources = page.getByRole("listbox");
        await expect(sources.getByRole("option")).toHaveText(["response:save"]);
        await sources.getByRole("option", { name: "response:save", exact: true }).click();
        await saveStepDialog(page);
        await saveStepDialog(page);
        await saveDraft(page);
        const version = await compiler.publish();
        expect(version.content.kind).toBe("CASE");
    } finally {
        await compiler.close();
    }
});

test("T11-R3 reusable flow/template page keys round-trip and resolve only in caller scope", async ({ page }) => {
    test.setTimeout(420_000);
    const scope = await editorScope(page, `fix1-pages-${randomUUID()}`);
    const compiler = await managedCompiler(page, scope);
    try {
        await createResource(page, "ELEMENT_CATALOG", "page-catalog");
        await saveDraft(page);
        const catalog = await compiler.publish();
        await createResource(page, "FLOW", "caller-flow");
        await page.getByRole("button", { name: "Edit step open", exact: true }).click();
        await selectResourceOption(page.getByRole("combobox", { name: "Action", exact: true }), "Click");
        await page.getByLabel("Action page").fill("detail");
        await page.getByRole("textbox", { name: "Target", exact: true }).fill("name");
        const flowSource: ResourceDocumentV1 = {
            kind: "FLOW",
            document: {
                schemaVersion: "1.0",
                steps: [
                    { id: "caller", action: "click", target: "name", pageKey: "detail" },
                    {
                        id: "capture",
                        action: "click",
                        target: "name",
                        pageKey: "detail",
                        observers: [{ id: "local", kind: "newPage", pageKey: "inside" }],
                    },
                    {
                        id: "local-child",
                        action: "click",
                        target: "name",
                        pageKey: "inside",
                    },
                ],
            },
        };
        await page.getByRole("dialog").getByRole("button", { name: "Save", exact: true }).click();
        await applyDocument(page, flowSource);
        await page.getByRole("button", { name: "Edit step caller", exact: true }).click();
        await expect(page.getByLabel("Action page")).toHaveValue("detail");
        await page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click();
        const flowDraft = await saveDraft(page);
        expect(flowDraft.content).toEqual(flowSource);
        const flow = await compiler.publish();
        await createResource(page, "ASSERTION", "caller-template");

        const templateSource: ResourceDocumentV1 = {
            kind: "ASSERTION",
            document: {
                schemaVersion: "1.0",
                assertions: [
                    {
                        id: "visible",
                        type: "ui",
                        target: "name",
                        pageKey: "detail",
                        operator: "visible",
                        expected: true,
                        severity: "BLOCK",
                        expectedSource: "REQ caller page",
                    },
                ],
            },
        };
        await applyDocument(page, templateSource);
        await page.getByRole("button", { name: "Edit visible", exact: true }).click();
        await expect(page.getByLabel("Page (omit for original page)")).toHaveValue("detail");
        await page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click();
        expect((await saveDraft(page)).content).toEqual(templateSource);
        const template = await compiler.publish();
        await createResource(page, "CASE", "caller-case");
        const callerSource: ResourceDocumentV1 = {
            kind: "CASE",
            document: {
                schemaVersion: "1.0",
                caseKey: "CALLER-CASE",
                title: "Caller pages",
                kind: "READ",
                roleKey: "reader",
                catalogVersionId: catalog.id,
                steps: [
                    {
                        id: "capture",
                        action: "click",
                        target: "name",
                        observers: [{ id: "popup", kind: "newPage", pageKey: "detail" }],
                    },
                    {
                        id: "flow",
                        action: "callFlow",
                        versionId: flow.id,
                        afterAssertions: [
                            {
                                id: "template",
                                type: "template",
                                versionId: template.id,
                                severity: "BLOCK",
                                expectedSource: "REQ caller scope",
                            },
                        ],
                    },
                    {
                        id: "after-flow",
                        action: "click",
                        target: "name",
                        pageKey: "detail",
                    },
                ],
            },
        };
        await applyDocument(page, callerSource);
        const openCaller = () => page.getByRole("button", { name: "Edit step after-flow", exact: true }).click();
        const callerPages = page.getByRole("combobox", { name: "Action page", exact: true });
        const saveCaller = async () => {
            await page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click();
            return saveDraft(page);
        };
        await openCaller();
        await expect(callerPages.getByText("detail", { exact: true })).toBeVisible();
        await callerPages.press("Enter");
        const availablePages = page.getByRole("listbox");
        await expect(availablePages.getByRole("option")).toHaveText(["—", "detail"]);
        await page.keyboard.press("Escape");
        await expect(callerPages).toBeFocused();
        expect((await saveCaller()).content).toEqual(callerSource);
        await compiler.publish();
        // Unresolved references in the imported document should still display clearly in the editor by original
        // identifier and must not be passed off as an existing page in the current space; the assertion keeps
        // the reference value so the user can later fix it through supported real asset flow.
        const invalid: ResourceDocumentV1 = {
            ...callerSource,
            document: {
                ...callerSource.document,
                steps: [
                    callerSource.document.steps[0],
                    ...callerSource.document.steps.slice(1, 2),
                    {
                        id: "after-flow",
                        action: "click",
                        target: "name",
                        pageKey: "inside",
                    },
                ],
            },
        };
        await applyDocument(page, invalid);
        await openCaller();
        await expect(callerPages).toContainText("inside");
        await callerPages.press("Enter");
        const unavailablePage = page.getByRole("option", { name: /inside/ });
        await expect(unavailablePage).toBeDisabled();
        await page.keyboard.press("Escape");
        await saveCaller();
        const publications: string[] = [];
        page.on("request", (r) => {
            if (r.method() === "POST" && r.url().endsWith("/publish")) publications.push(r.url());
        });
        const failed = await queueValidation(page, true);
        await compiler.compileValidation(failed.id);
        await expect
            .poll(
                async () =>
                    (await (await page.request.get(`/api/v1/workspaces/${scope.workspaceId}/jobs/${failed.id}`)).json())
                        .outcome,
            )
            .toBe("FAILED");
        expect(
            (
                await page.request.get(`/api/v1/workspaces/${scope.workspaceId}/jobs/${failed.id}/validation-receipt`)
            ).status(),
        ).toBe(404);
        await expect(page.getByRole("dialog", { name: "Operation failed" })).toContainText("UNKNOWN_PAGE_KEY");
        await acknowledgeOperation(page, "Compilation validation failed", "failed");
        expect(publications).toEqual([]);
    } finally {
        await compiler.close();
    }
});

test("T11-R4 delayed real J1 receipt cannot validate a saved candidate or queued J2", async ({ page }) => {
    test.setTimeout(360_000);
    const scope = await editorScope(page, `fix1-receipt-${randomUUID()}`);
    const compiler = await managedCompiler(page, scope);
    let heldJob = "";
    let receipts: Awaited<ReturnType<typeof holdValidationReceipt>> | undefined;
    await withCleanup(
        async () => {
            receipts = await holdValidationReceipt(
                page,
                (url) =>
                    url.origin === testOrigin &&
                    url.pathname === `/api/v1/workspaces/${scope.workspaceId}/jobs/${heldJob}/validation-receipt`,
            );
            await createResource(page, "ELEMENT_CATALOG", "receipt-catalog");
            const firstDraft = await saveDraft(page);
            const publications: string[] = [];
            page.on("request", (request) => {
                if (request.method() === "POST" && request.url().endsWith("/publish"))
                    publications.push(request.postDataJSON().validationReceiptId);
            });
            const j1 = await queueValidation(page, true);
            heldJob = j1.id;
            await compiler.compile();
            await receipts.holding();
            await expect(page.getByRole("dialog", { name: "Operation succeeded", exact: true })).toHaveCount(0);
            const progress = page.getByRole("dialog", { name: "Operation feedback", exact: true });
            await progress.getByRole("button", { name: "Close", exact: true }).click();
            await expect(progress).toBeHidden();
            await page.getByRole("button", { name: "Edit element", exact: true }).click();
            await page.getByRole("textbox", { name: "VeriQ-ID", exact: true }).fill("next-revision");
            await page.getByRole("button", { name: "Apply", exact: true }).click();
            const next = await saveDraft(page);
            expect(next.revision).toBe(firstDraft.revision + 1);
            const j2 = await queueValidation(page, true);
            expect(j2.id).not.toBe(j1.id);
            receipts.release();
            await receipts.delivered();
            // Wait for the next real J2 state poll before checking the UI, giving the old callback a chance at
            // browser and render scheduling, avoiding mistaking new content appearing immediately after the
            // switch for a late response having been isolated; the barrier holds only one J1 receipt, and later
            // J2 requests still reach the server normally.
            await page.waitForResponse((response) => response.url().endsWith(`/jobs/${j2.id}`));
            await expect(
                page.getByText(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12} · /),
            ).toHaveCount(0);
            await expect(page.getByRole("dialog", { name: "Operation feedback", exact: true })).toBeVisible();
            await expect(page.getByRole("button", { name: "Publish version", includeHidden: true })).toBeDisabled();
            expect(publications).toEqual([]);
            const received = page.waitForResponse(
                (response) => response.url().endsWith(`/jobs/${j2.id}/validation-receipt`) && response.ok(),
                { timeout: 120_000 },
            );
            await compiler.compile();
            const receipt = await (await received).json();
            expect(receipt.revision).toBe(next.revision);
            await acknowledgeOperation(page, "Version published");
            expect(publications).toEqual([receipt.id]);
            await expect(page.getByRole("button", { name: "Publish version" })).toBeEnabled();
            if (next.content.kind !== "ELEMENT_CATALOG") throw new Error("Expected catalog");
            await applyDocument(page, {
                ...next.content,
                document: {
                    ...next.content.document,
                    elements: [{ key: "name", locator: { by: "veriqId", value: "applied-only" } }],
                },
            });
            await expect(
                page.getByText(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12} · /),
            ).toHaveCount(0);
            await page.getByRole("button", { name: "Publish version" }).click();
            await acknowledgeOperation(page, "Unsaved changes", "failed");
            expect(publications).toEqual([receipt.id]);
        },
        () =>
            withCleanup(
                async () => {
                    await receipts?.close();
                },
                () => compiler.close(),
            ),
    );
});

/**
 * Observe string and mixed JSON arrays through real resource creation, JSON Apply, and draft saving; duplicate
 * values cannot merge nodes, input cannot remount, and deleting an ancestor row must preserve nested surviving
 * nodes, with the final body containing only original business values and no private row markers.
 */
test("primitive rows preserve focused survivors and persist only business values", async ({ page }) => {
    test.setTimeout(90_000);
    await editorScope(page, `primitive-rows-${randomUUID()}`);
    await createResource(page, "DATASET", `primitive-dataset-${randomUUID()}`);
    const dataset = {
        kind: "DATASET",
        document: {
            schemaVersion: "1.0",
            columns: { payload: "array" },
            rows: [
                {
                    key: "row_1",
                    values: { payload: ["same", "same", "", ["same", "same"], { flag: true }] },
                },
            ],
        },
    } satisfies ResourceDocumentV1;
    await applyDocument(page, dataset);
    const nested = page.getByRole("textbox", { name: "payload[3][1]", exact: true });
    const survivor = await nested.elementHandle();
    if (!survivor) throw new Error("Missing nested primitive row");
    await nested.focus();
    await nested.press("End");
    await nested.pressSequentially(" edited");
    await expect(nested).toHaveValue("same edited");
    expect(await survivor.evaluate((node) => node === document.activeElement)).toBe(true);
    const root = page.getByRole("heading", { name: "payload (array)", exact: true }).locator("..");
    const addValue = root.getByRole("button", { name: "Add value", exact: true }).last();
    // A native click activates the preceding delete button without moving keyboard focus to it, so the
    // surviving input node's focus can be observed directly; do not rewrite the DOM, value, or product event
    // handling, and additions/removals still go entirely through real React controls.
    await root
        .getByRole("button", { name: "Remove 0", exact: true })
        .first()
        .evaluate((button) => (button as HTMLButtonElement).click());
    const shifted = page.getByRole("textbox", { name: "payload[2][1]", exact: true });
    await expect(shifted).toHaveValue("same edited");
    expect(await shifted.evaluate((node, retained) => node === retained, survivor)).toBe(true);
    expect(await survivor.evaluate((node) => node === document.activeElement)).toBe(true);
    await addValue.click();
    await root.getByRole("button", { name: "Remove 4", exact: true }).click();
    await addValue.click();
    const expected: ResourceDocumentV1 = {
        ...dataset,
        document: {
            ...dataset.document,
            rows: [
                {
                    key: "row_1",
                    values: { payload: ["same", "", ["same", "same edited"], { flag: true }, ""] },
                },
            ],
        },
    };
    expect((await saveDraft(page)).content).toEqual(expected);
    // Authoritative imports of the same length and of shorter and longer lengths all start a new row lifecycle;
    // old duplicate-value markers cannot be guessed as a new array identity. Each round is saved and the real
    // server draft read through the supported JSON Apply.
    for (const payload of [["fresh", "", ["x", "y"], { flag: false }, ""], [], ["a", "b", "c", "d", "e", "f"]]) {
        const replacement: ResourceDocumentV1 = {
            ...dataset,
            document: { ...dataset.document, rows: [{ key: "row_1", values: { payload } }] },
        };
        await applyDocument(page, replacement);
        expect(await survivor.evaluate((node) => node.isConnected)).toBe(false);
        expect((await saveDraft(page)).content).toEqual(replacement);
    }
    await createResource(page, "ENVIRONMENT", `primitive-environment-${randomUUID()}`);
    const environment = (await saveDraft(page)).content;
    if (environment.kind !== "ENVIRONMENT") throw new Error("Expected environment document");
    const origins: [string, ...string[]] = ["http://one.example", "http://two.example", "http://two.example"];
    const [firstRole, ...otherRoles] = environment.document.roles;
    if (!firstRole) throw new Error("Expected environment role");
    await applyDocument(page, {
        ...environment,
        document: { ...environment.document, allowedOrigins: origins, roles: [firstRole, ...otherRoles] },
    });
    const group = page
        .locator("section")
        .filter({ has: page.getByRole("textbox", { name: "Allowed origins 1", exact: true }) })
        .last();
    const last = group.getByRole("textbox", { name: "Allowed origins 3", exact: true });
    const stringSurvivor = await last.elementHandle();
    if (!stringSurvivor) throw new Error("Missing string row");
    await last.focus();
    await last.press("End");
    await last.pressSequentially(":8443");
    const removeFirst = group.getByRole("button", { name: "Remove · Allowed origins 1", exact: true });
    await expect(removeFirst).toBeEnabled();
    await removeFirst.evaluate((button) => (button as HTMLButtonElement).click());
    await expect(last).toHaveCount(0);
    const remaining = group.getByRole("textbox", { name: "Allowed origins 2", exact: true });
    expect(await remaining.evaluate((node, retained) => node === retained, stringSurvivor)).toBe(true);
    expect(await stringSurvivor.evaluate((node) => node === document.activeElement)).toBe(true);
    await group.getByRole("button", { name: "Add Allowed origins" }).click();
    const appended = group.getByRole("textbox", { name: "Allowed origins 3", exact: true });
    await expect(appended).toHaveValue("");
    await group.getByRole("button", { name: "Remove · Allowed origins 3", exact: true }).click();
    await expect(appended).toHaveCount(0);
    await expect(remaining).toHaveValue("http://two.example:8443");
    await group.getByRole("button", { name: "Add Allowed origins" }).click();
    await group.getByRole("textbox", { name: "Allowed origins 3", exact: true }).fill("http://three.example");
    expect((await saveDraft(page)).content).toEqual({
        ...environment,
        document: {
            ...environment.document,
            allowedOrigins: ["http://two.example", "http://two.example:8443", "http://three.example"],
        },
    });
    await createResource(page, "CASE", `field-labels-${randomUUID()}`);
    // Association checks span text, enum, number, checkbox, and version dropdown branches while retaining the
    // original test identifiers and RHF inputs; check only real input.labels/htmlFor/id, not visible text or
    // aria-label as a substitute for label association.
    for (const [role, name] of [
        ["textbox", "Title"],
        ["combobox", "Case kind"],
        ["combobox", "Catalog version"],
        ["spinbutton", "Timeout"],
    ] as const) {
        if (name === "Timeout") await page.getByRole("button", { name: "Edit step open", exact: true }).click();
        expect(
            await page.getByRole(role, { name, exact: true }).evaluate((element) => {
                const control = element as HTMLInputElement | HTMLButtonElement;
                return (
                    !!control.id && [...(control.labels ?? [])].some((fieldLabel) => fieldLabel.htmlFor === control.id)
                );
            }),
        ).toBe(true);
    }
    await expect(page.getByRole("checkbox", { name: "Critical", exact: true })).toHaveAccessibleName("Critical");
});

/**
 * Create a fixed data version for the edit flow through the actual server compilation and publish API; callers
 * can continue verifying visible controls and the saved draft.
 */
async function publishWriterDataset(page: Page, scope: Awaited<ReturnType<typeof editorScope>>) {
    await createResource(page, "DATASET", "source-data");
    await saveDraft(page);
    const compiler = await managedCompiler(page, scope);
    try {
        return await compiler.publish();
    } finally {
        await compiler.close();
    }
}

/**
 * A failed receipt read must stop publication. Retrying starts a new compilation.
 */
test("dataset JSON actions report their results and keep compiler feedback in one dialog", async ({ page }) => {
    test.setTimeout(360_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    const { workspaceId, headers } = await editorScope(page, `dataset-json-feedback-${randomUUID()}`);
    const base = `/api/v1/workspaces/${workspaceId}/resources`;
    const content = {
        kind: "DATASET",
        document: {
            schemaVersion: "2.0",
            shape: "TABLE",
            fields: { label: { type: "string", required: true, nullable: false } },
            source: { kind: "STATIC", rows: [{ key: "before", values: { label: "Original" } }] },
        },
    };
    const created = await page.request.post(base, {
        headers,
        data: { kind: "DATASET", name: "JSON feedback dataset", key: "JSON_FEEDBACK_DATASET", content },
    });
    expect(created.status(), await created.text()).toBe(201);
    const { id } = await created.json();
    await page.goto(`/resources/datasets/${id}?workspaceId=${workspaceId}`);
    await page.getByRole("tab", { name: "Data (JSON)", exact: true }).click();
    const panel = page.getByRole("tabpanel", { name: "Data (JSON)", exact: true });
    const discard = panel.getByRole("button", { name: "Discard JSON changes", exact: true });
    const apply = panel.getByRole("button", { name: "Apply JSON", exact: true });
    const save = panel.getByRole("button", { name: "Save draft", exact: true });
    const publish = panel.getByRole("button", { name: "Publish version", exact: true });
    await replaceEditorJson(page, '{"draft_marker":}');
    await apply.click();
    await expect(page.getByRole("dialog")).not.toContainText("draft_marker");
    await acknowledgeOperation(page, "Enter a valid JSON object", "failed");
    await expect(panel.locator(".view-lines")).toContainText("draft_marker");
    await discard.click();
    await acknowledgeOperation(page, "JSON changes discarded");
    await expect(discard).toBeFocused();

    content.document.source.rows[0].values.label = "Updated locally";
    await replaceEditorJson(page, JSON.stringify(content));
    await apply.click();
    await acknowledgeOperation(page, "JSON applied to the draft editor");
    await save.click();
    await acknowledgeOperation(page, "Saved");
    await chooseLanguage(page, "zh");
    await expect(page.getByRole("button", { name: "编译校验", exact: true })).toHaveCount(0);
    const publications: string[] = [];
    page.on("request", (request) => {
        if (request.method() === "POST" && request.url().endsWith(`/${id}/publish`))
            publications.push(request.postDataJSON().validationReceiptId);
    });
    const receipt = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route(
        (url) =>
            url.pathname.startsWith(`/api/v1/workspaces/${workspaceId}/jobs`) &&
            url.pathname.endsWith("/validation-receipt"),
        async (route) => {
            receipt.resolve();
            await release.promise;
            await route.abort("failed");
        },
        { times: 1 },
    );
    const waiting = page.getByRole("dialog", { name: "操作反馈", exact: true });
    const compilationFailed = page.getByRole("dialog", { name: "操作失败", exact: true });
    const compiler = await managedCompiler(page, { workspaceId }, "dataset-json-feedback");
    const queuedResponse = page.waitForResponse((response) => response.url().endsWith(`/${id}/validate`));
    try {
        await page.getByRole("button", { name: "发布版本", exact: true }).click();
        const queued = await queuedResponse;
        expect(queued.status(), await queued.text()).toBe(202);
        await expect(waiting).toBeVisible();
        await expect(waiting).toContainText("编译");
        await waiting.evaluate((dialog) => dialog.setAttribute("data-test-original-dialog", "true"));
        await compiler.compileValidation((await queued.json()).id);
        await receipt.promise;
        await expect(waiting.locator(".vq-operation-message")).toHaveText("正在核对编译校验回执…");
        await expect(waiting.locator(".vq-operation-message")).toHaveCSS("text-align", "center");
    } finally {
        release.resolve();
        await compiler.close();
    }
    await expect(compilationFailed).toHaveAttribute("data-test-original-dialog", "true");
    expect(publications).toEqual([]);
    await compilationFailed.getByRole("button", { name: "确定", exact: true }).click();
    await expect(page.getByRole("button", { name: "发布版本", exact: true })).toBeFocused();
    await chooseLanguage(page, "en");
    const succeeded = page.getByRole("dialog", { name: "Operation succeeded", exact: true });
    const failed = page.getByRole("dialog", { name: "Operation failed", exact: true });
    await expect(panel.getByText(/Compilation finished|No successful validation receipt/)).toHaveCount(0);

    await expect(save).toHaveClass(/\bvq-btn-secondary\b/u);
    await expect(publish).toHaveClass(/\bvq-btn-primary\b/u);
    const proved = page.waitForResponse((response) => response.url().endsWith("/validation-receipt") && response.ok());
    const published = page.waitForResponse((response) => response.url().endsWith(`/${id}/publish`));
    const retryCompiler = await managedCompiler(page, { workspaceId }, "dataset-json-retry");
    const retryJob = await queueValidation(page, true);
    await withCleanup(async () => {
        await retryCompiler.compileValidation(retryJob.id);
    }, retryCompiler.close);
    const proof = await (await proved).json();
    expect(proof.jobId).toBe(retryJob.id);
    for (const value of [proof.id, proof.engineVersion, proof.sourceHash, proof.compiledBundleSha256]) {
        await expect(succeeded).not.toContainText(value);
    }
    const versionResponse = await published;
    expect(versionResponse.status(), await versionResponse.text()).toBe(201);
    const version = await versionResponse.json();
    expect(versionResponse.request().postDataJSON()).toEqual({
        revision: proof.revision,
        validationReceiptId: proof.id,
    });
    await expect(succeeded).toContainText("Version published");
    for (const value of [`v${version.versionNo}`, version.id, version.sha256]) {
        await expect(succeeded).not.toContainText(value);
    }
    await acknowledgeOperation(page, "Version published");
    expect(publications).toEqual([proof.id]);
    await page.getByRole("tab", { name: "Versions", exact: true }).click();
    const versions = page.getByRole("tabpanel", { name: "Versions", exact: true });
    await expect(versions.getByRole("combobox", { name: "Base version" })).toHaveValue(
        `v${version.versionNo} ${version.id.slice(-12)}`,
    );
    await page.getByRole("tab", { name: "Data (JSON)", exact: true }).click();

    // V2 preflight rejects duplicate keys before a draft can be saved.
    const path = "/api/v1/workspaces/" + workspaceId + "/resources/" + id + "/draft";
    const original = await (await page.request.get(path)).json();
    content.document.source.rows.push({ key: "before", values: { label: "Duplicate row key" } });
    const rejected = await page.request.put(path, { headers, data: { revision: original.revision, content } });
    expect(rejected.status()).toBe(422);
    expect(await (await page.request.get(path)).json()).toEqual(original);
    // V1 preserves the same compiler diagnostic coverage for historical drafts.
    const invalid = {
        kind: "DATASET",
        document: { schemaVersion: "1.0", columns: { label: "string" }, rows: content.document.source.rows },
    };
    await replaceEditorJson(page, JSON.stringify(invalid));
    await apply.click();
    await acknowledgeOperation(page, "JSON applied to the draft editor");
    await save.click();
    await acknowledgeOperation(page, "Saved");
    await page.getByRole("tab", { name: "Data (Form)", exact: true }).click();
    const form = page.getByRole("tabpanel", { name: "Data (Form)", exact: true });
    const badJob = await queueValidation(page, true);
    const badCompiler = await managedCompiler(page, { workspaceId }, "dataset-json-diagnostics");
    await withCleanup(badCompiler.compile, badCompiler.close);
    await expect(failed.getByRole("list", { name: "Compiler diagnostics" })).toContainText("DUPLICATE_ID");
    await acknowledgeOperation(page, "Compilation validation failed", "failed");
    await expect(form.getByText("DUPLICATE_ID", { exact: true })).toHaveCount(0);
    await expect(form.getByRole("button", { name: "Publish version", exact: true })).toBeEnabled();
    expect(publications).toEqual([proof.id]);
    const status = await page.request.get(`/api/v1/workspaces/${workspaceId}/jobs/${badJob.id}`);
    expect(await status.json()).toMatchObject({ state: "FINISHED", outcome: "FAILED" });
});

/**
 * Without a receipt, the publish button must obtain the current receipt through a real compilation job, and
 * continue publishing on success; the same dialog must also report compilation failure.
 */
test("dataset JSON publishes after real compilation and stops on unsafe drafts", async ({ page }) => {
    test.setTimeout(300_000);
    const scope = await editorScope(page, `json-autopublish-${randomUUID()}`);
    const dataset = await createResource(page, "DATASET", "json_auto_publish");
    const base = `/api/v1/workspaces/${scope.workspaceId}`;
    const source = `${base}/resources/${dataset.id}`;
    await page.getByRole("tab", { name: "Data (JSON)", exact: true }).click();
    const publish = page.getByRole("button", { name: "Publish version", exact: true });
    await expect(publish).toBeEnabled();
    const writes: string[] = [];
    page.on("request", (request) => {
        if (["PUT", "POST"].includes(request.method()) && new URL(request.url()).pathname.startsWith(`${source}/`)) {
            writes.push(new URL(request.url()).pathname);
        }
    });
    await replaceEditorJson(page, "{");
    await publish.click();
    await acknowledgeOperation(page, /Unapplied JSON changes/u, "failed");
    expect(writes).toEqual([]);
    await page.getByRole("button", { name: "Discard JSON changes", exact: true }).click();
    await acknowledgeOperation(page, "JSON changes discarded");

    const waiting = page.getByRole("dialog", { name: "Operation feedback", exact: true });
    const succeeded = page.getByRole("dialog", { name: "Operation succeeded", exact: true });
    const compiler = await managedCompiler(page, scope, "dataset-json-autopublish");
    const queued = page.waitForResponse((response) => response.url().endsWith(`${source}/validate`));
    // Listen for the actual publish response before clicking, confirming that verification queuing writes only
    // the verification request and the single HTTP publish response arrives only after compilation completes.
    const publications: Response[] = [];
    const recordPublication = (response: Response) => {
        if (response.request().method() === "POST" && response.url().endsWith(`${source}/publish`)) {
            publications.push(response);
        }
    };
    page.on("response", recordPublication);
    try {
        await publish.click();
        const jobResponse = await queued;
        expect(jobResponse.status(), await jobResponse.text()).toBe(202);
        const { id: jobId } = await jobResponse.json();
        await expect(waiting).toContainText(/compil/iu);
        await waiting.evaluate((dialog) => dialog.setAttribute("data-original-dialog", "true"));
        expect(writes).toEqual([`${source}/validate`]);
        await compiler.compileValidation(jobId);
        await expect(succeeded).toHaveAttribute("data-original-dialog", "true");
        expect(publications).toHaveLength(1);
        const version = requirePresent(publications[0]);
        expect(version.status(), await version.text()).toBe(201);
        const receipt = await page.request.get(`${base}/jobs/${jobId}/validation-receipt`);
        expect(receipt.status(), await receipt.text()).toBe(200);
        const { id, revision } = await receipt.json();
        expect(version.request().postDataJSON()).toEqual({ revision, validationReceiptId: id });
        const publishedVersion = await version.json();
        for (const value of [`v${publishedVersion.versionNo}`, publishedVersion.id, publishedVersion.sha256]) {
            await expect(succeeded).not.toContainText(value);
        }
        await acknowledgeOperation(page, "Version published");
        expect(writes).toEqual([`${source}/validate`, `${source}/publish`]);

        // Historical V1 duplicate keys are rejected during compilation. No
        // second publish or implicit save may follow the diagnostic.
        const invalid = {
            kind: "DATASET",
            document: {
                schemaVersion: "1.0",
                columns: { label: "string" },
                rows: ["first", "second"].map((label) => ({ key: "duplicate", values: { label } })),
            },
        };
        await replaceEditorJson(page, JSON.stringify(invalid));
        await page.getByRole("button", { name: "Apply JSON", exact: true }).click();
        await acknowledgeOperation(page, "JSON applied to the draft editor");
        await publish.click();
        await acknowledgeOperation(page, "Unsaved changes. Save before validation or publication", "failed");
        expect(writes).toEqual([`${source}/validate`, `${source}/publish`]);
        await saveDraft(page);
        const failingQueue = page.waitForResponse((response) => response.url().endsWith(`${source}/validate`));
        await publish.click();
        const failingJob = await failingQueue;
        expect(failingJob.status(), await failingJob.text()).toBe(202);
        await compiler.compileValidation((await failingJob.json()).id);
        const failed = page.getByRole("dialog", { name: "Operation failed", exact: true });
        await expect(failed.getByRole("list", { name: "Compiler diagnostics" })).toContainText("DUPLICATE_ID");
        await acknowledgeOperation(page, "Compilation validation failed", "failed");
        expect(writes).toEqual([`${source}/validate`, `${source}/publish`, `${source}/draft`, `${source}/validate`]);
    } finally {
        page.off("response", recordPublication);
        await compiler.close();
    }
});

/**
 * Defer an issued valid receipt and update the draft from another request; when the receipt returns it must
 * not submit a publish, and the request must prompt the user to handle the new revision.
 */
test("dataset JSON refuses an automatic publication after the saved revision moves", async ({ page }) => {
    test.setTimeout(90_000);
    const scope = await editorScope(page, `json-stale-publish-${randomUUID()}`);
    const dataset = await createResource(page, "DATASET", "json_stale_publish");
    const base = `/api/v1/workspaces/${scope.workspaceId}`;
    const source = `${base}/resources/${dataset.id}`;
    const initial = await page.request.get(`${source}/draft`);
    expect(initial.status(), await initial.text()).toBe(200);
    const { revision, content } = await initial.json();
    await page.getByRole("tab", { name: "Data (JSON)", exact: true }).click();
    const published: string[] = [];
    page.on("request", (request) => {
        if (request.method() === "POST" && request.url().endsWith(`${source}/publish`)) published.push(request.url());
    });
    const compiler = await managedCompiler(page, scope, "dataset-json-stale");
    const receipt = await holdValidationReceipt(
        page,
        (url) => url.pathname.startsWith(`${base}/jobs/`) && url.pathname.endsWith("/validation-receipt"),
    );
    await withCleanup(
        async () => {
            const queued = page.waitForResponse((response) => response.url().endsWith(`${source}/validate`));
            await page.getByRole("button", { name: "Publish version", exact: true }).click();
            const job = await queued;
            expect(job.status(), await job.text()).toBe(202);
            await compiler.compileValidation((await job.json()).id);
            await receipt.holding();
            content.document.source.rows[0].values.name = "Saved by another session";
            const updated = await page.request.put(`${source}/draft`, {
                headers: scope.headers,
                data: { revision, content },
            });
            expect(updated.status(), await updated.text()).toBe(200);
            expect((await updated.json()).revision).toBe(revision + 1);
            receipt.release();
            await receipt.delivered();
            await acknowledgeOperation(page, "The content has changed", "failed");
            expect(published).toEqual([]);
            await expect(page.getByRole("button", { name: "Reload remote draft", exact: true })).toBeVisible();
        },
        () => withCleanup(receipt.close, compiler.close),
    );
});

/**
 * When publishing has received the actual compilation receipt the waiting box can still be closed; the
 * in-flight pre-publish preview must be canceled, confirming no further write is sent to the control service.
 */
test("closing automatic dataset JSON publication stops before the write", async ({ page }) => {
    test.setTimeout(90_000);
    const scope = await editorScope(page, `json-cancel-publish-${randomUUID()}`);
    const dataset = await createResource(page, "DATASET", "json_cancel_publish");
    const source = `/api/v1/workspaces/${scope.workspaceId}/resources/${dataset.id}`;
    await page.getByRole("tab", { name: "Data (JSON)", exact: true }).click();
    const publish = page.getByRole("button", { name: "Publish version", exact: true });
    const waiting = page.getByRole("dialog", { name: "Operation feedback", exact: true });
    const writes: string[] = [];
    page.on("request", (request) => {
        if (request.method() === "POST" && request.url().endsWith(`${source}/publish`)) writes.push(request.url());
    });
    const compiler = await managedCompiler(page, scope, "dataset-json-cancel");
    let preview: Awaited<ReturnType<typeof holdValidationReceipt>> | undefined;
    await withCleanup(
        async () => {
            const queued = page.waitForResponse((response) => response.url().endsWith(`${source}/validate`));
            await publish.click();
            const job = await queued;
            expect(job.status(), await job.text()).toBe(202);
            // First wait for the compilation job to enqueue, then defer the next preview response, so the
            // close-waiting-box assertion covers only the final check after the compilation receipt.
            preview = await holdValidationReceipt(page, (url) => url.pathname === `${source}/validation-preview`);
            await compiler.compileValidation((await job.json()).id);
            await preview.holding();
            await expect(waiting).toContainText("Publishing version");
            const aborted = page.waitForEvent("requestfailed", (request) =>
                request.url().endsWith(`${source}/validation-preview`),
            );
            await waiting.getByRole("button", { name: "Close", exact: true }).click();
            await aborted;
            preview.release();
            await preview.delivered();
            await expect(publish).toBeEnabled();
            expect(writes).toEqual([]);
        },
        () => withCleanup(async () => await preview?.close(), compiler.close),
    );
});

test("copy dataset opens an independent target draft", async ({ page }) => {
    test.setTimeout(180_000);
    const scope = await editorScope(page, `copy-source-${randomUUID().slice(0, 8)}`);
    const target = await createWorkspace(page.request, scope.headers, {
        key: `copy-target-${randomUUID()}`,
        name: "Copy target",
    });
    const targetId = target.workspaceId;
    await expect(page.getByRole("button", { name: "Copy dataset" })).toBeVisible();
    const version = await publishWriterDataset(page, scope);
    await closeResourceEditor(page);
    await page.reload();
    await chooseWorkspace(page, targetId);
    await page.getByRole("button", { name: "Copy dataset" }).click();
    const dialog = page.getByRole("dialog", { name: "Copy dataset" });
    await dialog.getByRole("combobox", { name: "Source workspace", exact: true }).fill(scope.key);
    await page.getByRole("option", { name: scope.key, exact: true }).click();
    await selectResourceOption(dialog.getByLabel("Published version"), `source-data SOURCE-DATA v${version.versionNo}`);
    await dialog.getByLabel("Key", { exact: true }).fill("checkout.copied-data");
    await dialog.getByLabel("Name", { exact: true }).fill("Copied data");
    const response = page.waitForResponse(
        (r) => r.url().endsWith("/dataset-copies") && r.request().method() === "POST",
    );
    await dialog.getByRole("button", { name: "Create draft" }).click();
    const copied = await response;
    expect(copied.status(), await copied.text()).toBe(201);
    await acknowledgeOperation(page, "Dataset draft copied");
    const resource = await copied.json();
    expect(resource.id).not.toBe(version.resourceId);
    expect(resource.key).toBe("CHECKOUT.COPIED-DATA");
    await expect(page.getByRole("main").getByRole("heading", { name: "Copied data", level: 1 })).toBeVisible();
    const draft = await page.request.get(`/api/v1/workspaces/${targetId}/resources/${resource.id}/draft`);
    expect((await draft.json()).content).toEqual(version.content);
});

test("copy dataset respects viewer and editor roles in the shared dialog", async ({ page, browser }) => {
    const target = await editorScope(page, `role-target-${randomUUID()}`);
    const source = await createWorkspace(page.request, target.headers, {
        key: `role-source-${randomUUID()}`,
        name: "Read only source",
    });
    const sourceId = source.workspaceId;
    const dataset = await page.request.post(`/api/v1/workspaces/${sourceId}/resources`, {
        headers: target.headers,
        data: {
            kind: "DATASET",
            key: "VISIBLE_DATASET",
            name: "Visible dataset",
            content: {
                kind: "DATASET",
                document: {
                    schemaVersion: "2.0",
                    shape: "TABLE",
                    fields: { name: { type: "string", required: true, nullable: false } },
                    source: {
                        kind: "STATIC",
                        rows: Array.from({ length: 7 }, (_, index) => ({
                            key: `sample_${index + 1}`,
                            values: { name: `Example ${index + 1}` },
                        })),
                    },
                },
            },
        },
    });
    expect(dataset.status()).toBe(201);
    const email = [`dataset-member-${randomUUID()}`, "example.com"].join("@");
    const password = "Dataset member 123!";
    const origin = new URL(page.url()).origin;
    const member = await browser.newContext({ baseURL: origin });
    try {
        const user = await page.request.post("/api/v1/admin/users", {
            headers: target.headers,
            data: { email, displayName: "Dataset member", password, systemAdmin: false },
        });
        expect(user.status()).toBe(201);
        const { headers } = await loginSession(member.request, origin, { email, password });
        for (const [id, role] of [
            [sourceId, "VIEWER"],
            [target.workspaceId, "EDITOR"],
        ]) {
            const invite = await page.request.post(`/api/v1/workspaces/${id}/invitations`, {
                headers: target.headers,
                data: { email, role },
            });
            expect(invite.status()).toBe(201);
            const fragment = new URL((await invite.json()).invitationUrl).hash;
            const token = new URLSearchParams(fragment.slice(1)).get("token");
            expect(
                (await member.request.post("/api/v1/auth/invitations/accept", { headers, data: { token } })).status(),
            ).toBe(200);
        }
        const view = await member.newPage();
        await view.goto("/resources/datasets");
        await chooseWorkspace(view, sourceId);
        await expect(view.getByRole("cell", { name: "Visible dataset", exact: true })).toBeVisible();
        await expect(view.getByRole("button", { name: "Download", exact: true })).toBeDisabled();
        await expect(view.getByRole("button", { name: "New dataset", exact: true })).toBeDisabled();
        await expect(view.getByRole("button", { name: "Copy dataset" })).toHaveCount(0);
        await view.getByRole("link", { name: "Details for Visible dataset (VISIBLE_DATASET)" }).click();
        const editor = view.getByRole("article");
        const size = editor.getByRole("combobox", { name: "Dataset rows per page" });
        await expect(size).toBeEnabled();
        await selectResourceOption(size, "5");
        await editor
            .getByRole("navigation", { name: "Dataset row pagination", exact: true })
            .getByRole("button", { name: "Next", exact: true })
            .click();
        const key = editor.getByRole("textbox", { name: "Row key", exact: true }).first();
        await expect(key).toHaveValue("sample_6");
        await expect(key).toBeDisabled();
        await expect(editor.getByRole("button", { name: "Add row", exact: true })).toBeDisabled();
        await expect(editor.getByRole("button", { name: "Download", exact: true })).toBeDisabled();
        await closeResourceEditor(view);
        await chooseWorkspace(view, target.workspaceId);
        const loaded = view.waitForResponse((r) => new URL(r.url()).pathname === "/api/v1/workspaces");
        await view.getByRole("button", { name: "Copy dataset" }).click();
        // The first open reads the current session's membership. Here check the candidate list after the
        // actual query completes, preventing an empty loading state from masquerading as correct filtering.
        const dialog = view.getByRole("dialog", { name: "Copy dataset" });
        await expect(dialog).toBeVisible();
        await loaded;
        await expect(dialog.getByRole("status")).toHaveCount(0);
        await dialog.getByRole("combobox", { name: "Source workspace", exact: true }).press("Enter");
        const sources = view.getByRole("listbox");
        await expect(sources.getByRole("option")).toHaveCount(0);
        await expect(dialog.getByText("No matching workspaces.", { exact: true })).toBeVisible();
        await expect(sources.getByRole("option", { name: "Read only source" })).toHaveCount(0);
        await view.keyboard.press("Escape");
    } finally {
        await member.close();
    }
});

/**
 * Verify two-phase import of tables and trees using the real create form and draft API; neither failed nor
 * successful preflight may overwrite server data early.
 */
test("imports table and tree drafts with validation preview", async ({ page }) => {
    test.setTimeout(90_000);
    const scope = await editorScope(page, `static-import-${randomUUID()}`);
    for (const shape of ["TABLE", "TREE"]) {
        await closeResourceEditor(page);
        const form = await openResourceCreateForm(page, "DATASET");
        await expect(form.getByLabel("Dataset format")).toBeVisible();
        await selectResourceOption(
            form.getByLabel("Dataset format"),
            shape === "TABLE" ? "Static table" : "Static tree",
        );
        const key = "static_" + shape;
        await form.getByLabel("Key", { exact: true }).fill(key);
        await form.getByLabel("Name", { exact: true }).fill(key);
        const creating = page.waitForResponse((r) => r.url().endsWith("/resources") && r.request().method() === "POST");
        await form.getByRole("button", { name: "Create resource" }).click();
        const id = (await (await creating).json()).id;
        await acknowledgeOperation(page, "Resource created");
        const url = `/api/v1/workspaces/${scope.workspaceId}/resources/${id}/draft`;
        const original = await (await page.request.get(url)).json();
        const formTab = page.getByRole("tab", { name: "Data (Form)", exact: true });
        const importTab = page.getByRole("tab", { name: "Import", exact: true });
        await expect(page.getByRole("textbox", { name: "Row key", exact: true }).first()).toHaveValue("row_1");
        await importTab.click();
        const textFormat = page.getByRole("radio", { name: "Text", exact: true });
        const csvFormat = page.getByRole("radio", { name: "CSV", exact: true });
        await textFormat.check();
        const input = page.getByLabel("Import text");
        const apply = page.getByRole("button", { name: "Apply import" });
        const tree = shape === "TREE";
        const header = tree ? "key,parentKey,order,name" : "key,name";
        const row = tree ? "leaf,root,3," : "leaf,";
        const sample = tree ? "root,,0,x,y" : `${row}x,y`;
        await input.fill(`${header},extra\n${sample}`);
        const previewTable = page.getByRole("table", { name: "Import preview" });
        await expect(previewTable.getByRole("columnheader", { name: "extra (String)", exact: true })).toBeVisible();
        await expect(previewTable.getByRole("cell", { name: "y", exact: true })).toBeVisible();
        await expect(apply).toBeEnabled();
        expect(await (await page.request.get(url)).json()).toEqual(original);
        await csvFormat.check();
        await expect(apply).toBeDisabled();
        await expect(input).toHaveCount(0);
        await textFormat.check();
        await input.fill(header + "\n" + row + "x\n" + row + "y");
        await expect(page.getByText("3 · key · DATASET_DUPLICATE_ROW_KEY")).toBeVisible();
        await expect(apply).toBeDisabled();
        if (tree) {
            await input.fill(header + "\n" + row + "x");
            await expect(page.getByText("2 · parentKey · DATASET_ORPHAN_NODE")).toBeVisible();
            await expect(apply).toBeDisabled();
        }
        const name = 'hello, "world"\r\n  again\n\tlast';
        const csv = header + "\n" + row + '"hello, ""world""\r\n  again\n\tlast"' + (tree ? "\nroot,,0,root" : "");
        await csvFormat.check();
        await page
            .getByLabel("Import file", { exact: true })
            .setInputFiles({ name: "rows.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
        await expect(apply).toBeEnabled();
        await apply.click();
        await acknowledgeOperation(page, "Import applied to the draft. Save the draft to keep the changes");
        await formTab.click();
        await expect(page.getByRole("textbox", { name: "Row key", exact: true }).first()).toHaveValue("leaf");
        expect(await (await page.request.get(url)).json()).toEqual(original);
        const draft = await saveDraft(page);
        expect(draft.content.document).toMatchObject({
            shape,
            source: {
                rows: [
                    { key: "leaf", values: { name }, ...(tree ? { parentKey: "root", order: 3 } : {}) },
                    ...(tree ? [{ key: "root", values: { name: "root" }, parentKey: null, order: 0 }] : []),
                ],
            },
        });
        const cell = page.getByRole("article").getByRole("textbox", { name: "name", exact: true }).first();
        await expect(cell).toBeEditable();
        await expect(cell).toHaveValue(name.replaceAll("\r\n", "\n"));
        await cell.focus();
        await cell.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
        await cell.pressSequentially(" edited");
        const edited = await saveDraft(page);
        const editedContent = edited.content;
        if (
            editedContent.kind !== "DATASET" ||
            editedContent.document.schemaVersion !== "2.0" ||
            editedContent.document.source.kind !== "STATIC"
        )
            throw new Error("Expected a static dataset revision");
        expect(requirePresent(editedContent.document.source.rows[0]).values.name).toBe(name + " edited");
        if (tree) {
            // Renaming a parent key must synchronize child-row references; then edit the order and save,
            // checking the editor does not simulate sibling order by reordering arrays.
            const rootKey = page.getByRole("textbox", { name: "Row key", exact: true }).last();
            await rootKey.fill("renamed");
            await rootKey.press("Tab");
            const dataRows = page.getByRole("table", { name: "Dataset rows", exact: true });
            await expect(dataRows.getByRole("combobox", { name: "Parent node", exact: true }).first()).toHaveValue(
                "renamed",
            );
            await page.getByLabel("Sibling order").first().fill("7");
            expect((await saveDraft(page)).content.document).toMatchObject({
                source: { rows: [{ parentKey: "renamed", order: 7 }, { key: "renamed" }] },
            });
        } else {
            // The real form library deep-copies objects; go through file preflight, apply, and save again to
            // check values of prototype-named and dot-containing fields.
            await page.getByRole("button", { name: "Edit field", exact: true }).click();
            const editingField = page.getByRole("dialog", { name: "Edit field", exact: true });
            const field = editingField.getByRole("textbox", { name: "Field name", exact: true });
            await field.fill("__proto__");
            await editingField.getByRole("button", { name: "Apply", exact: true }).click();
            await expect(
                page
                    .getByRole("group", { name: "Dataset fields", exact: true })
                    .getByText("__proto__", { exact: true }),
            ).toBeVisible();
            await page.getByRole("button", { name: "Add field", exact: true }).click();
            const price = page.getByRole("dialog", { name: "Add field", exact: true });
            await price.getByRole("textbox", { name: "Field name", exact: true }).fill("price.usd");
            await selectResourceOption(price.getByRole("combobox", { name: "Field type", exact: true }), "Number");
            await price.getByRole("checkbox", { name: "Required", exact: true }).uncheck();
            await price.getByRole("checkbox", { name: "Nullable", exact: true }).check();
            await price.getByRole("button", { name: "Apply", exact: true }).click();
            const imported = [
                { key: "item", values: { ["__proto__"]: "typed", "price.usd": null } },
                { key: "absent", values: { ["__proto__"]: "still here" } },
            ];
            await importTab.click();
            await page.getByRole("radio", { name: "JSON", exact: true }).check();
            await expect(input).toHaveCount(0);
            const file = page.getByLabel("Import file", { exact: true });
            const uploadLimit = 10 * 1024 * 1024;
            await file.setInputFiles({
                name: "large.json",
                mimeType: "application/json",
                buffer: Buffer.alloc(uploadLimit + 1),
            });
            await acknowledgeOperation(page, "DATASET_SIZE_LIMIT", "failed");
            await expect(apply).toBeDisabled();
            const payload = Buffer.from(JSON.stringify(imported));
            const buffer = Buffer.alloc(uploadLimit, " ");
            payload.copy(buffer, buffer.length - payload.length);
            await file.setInputFiles({ name: "rows.json", mimeType: "application/json", buffer });
            await expect(apply).toBeEnabled();
            await apply.click();
            await acknowledgeOperation(page, "Import applied to the draft. Save the draft to keep the changes");
            const saved = (await saveDraft(page)).content;
            expect(saved.document).toMatchObject({
                fields: {
                    ["__proto__"]: { type: "string", required: true, nullable: false },
                    "price.usd": { type: "number", required: false, nullable: true },
                },
            });
            expect((saved.document as { source: { rows: unknown[] } }).source.rows).toEqual(imported);
        }
    }
});

/**
 * Sparse resources' declared counts and row counts can grow independently; verify only the current page is
 * rendered while later rows and fields can still be located, and real saving preserves undisplayed data.
 */
test("pages sparse static dataset rows and fields", async ({ page }) => {
    test.setTimeout(90_000);
    const scope = await editorScope(page, `sparse-form-${randomUUID()}`);
    const fields = Object.fromEntries(
        Array.from({ length: 97 }, (_, i) => ["f_" + i, { type: "string", required: false, nullable: false }]),
    );
    const rows = Array.from({ length: 113 }, (_, i) => ({ key: "r_" + i, values: i === 112 ? { f_96: "tail" } : {} }));
    const created = await page.request.post(`/api/v1/workspaces/${scope.workspaceId}/resources`, {
        headers: scope.headers,
        data: {
            kind: "DATASET",
            key: "SPARSE",
            name: "sparse",
            content: {
                kind: "DATASET",
                document: { schemaVersion: "2.0", shape: "TABLE", fields, source: { kind: "STATIC", rows } },
            },
        },
    });
    expect(created.status(), await created.text()).toBe(201);
    await page.goto("/resources/datasets");
    await chooseWorkspace(page, scope.workspaceId);
    await page.getByRole("link", { name: "Manage sparse (SPARSE)", exact: true }).click();
    await expect(page.getByRole("main").getByRole("heading", { name: "sparse", level: 1 })).toBeVisible();
    const article = page.getByRole("article");
    await selectResourceOption(article.getByRole("combobox", { name: "Dataset rows per page", exact: true }), "10");
    await expect(article.getByRole("textbox", { name: "Row key", exact: true })).toHaveCount(10);
    await expect(article.locator(".vq-dataset-field-name")).toHaveCount(Object.keys(fields).length);
    expect(await article.getByRole("textbox", { name: "Row key", exact: true }).count()).toBeLessThanOrEqual(20);
    const rowPages = article.getByRole("navigation", { name: "Dataset row pagination" });
    await expect(article.getByRole("navigation", { name: "Dataset field pagination" })).toHaveCount(0);
    for (const page of ["5", "7", "9", "11", "12"]) {
        await rowPages.getByRole("button", { name: page, exact: true }).click();
        await expect(rowPages.getByRole("button", { name: page, exact: true })).toHaveAttribute("aria-current", "page");
    }
    await expect(article.getByRole("textbox", { name: "Row key", exact: true }).last()).toHaveValue("r_112");
    const tail = article.getByRole("textbox", { name: "f_96", exact: true });
    await tail.fill("edited tail");
    const saved = await saveDraft(page);
    expect(saved.content.document).toMatchObject({
        source: { rows: rows.map((r, i) => (i === 112 ? { ...r, values: { f_96: "edited tail" } } : r)) },
    });
});

/**
 * Delete at a specified position through actual keyboard input, distinguishing two identical-looking line
 * breaks; also check that deleting the separator character still preserves two visible line boundaries.
 */
test("deletes the selected physical line break in a static dataset", async ({ page }) => {
    const scope = await editorScope(page, `line-edit-${randomUUID()}`);
    const rows = [
        { key: "adjacent", values: { body: "a\r\n\nb" } },
        { key: "separate", values: { body: "a\rX\nb" } },
    ];
    const created = await page.request.post(`/api/v1/workspaces/${scope.workspaceId}/resources`, {
        headers: scope.headers,
        data: {
            kind: "DATASET",
            key: "TEXT_ROWS",
            name: "Text rows",
            content: {
                kind: "DATASET",
                document: {
                    schemaVersion: "2.0",
                    shape: "TABLE",
                    fields: { body: { type: "string", required: true, nullable: false } },
                    source: { kind: "STATIC", rows: [] },
                },
            },
        },
    });
    expect(created.status(), await created.text()).toBe(201);
    await page.goto("/resources/datasets");
    await chooseWorkspace(page, scope.workspaceId);
    await page.getByRole("link", { name: "Manage Text rows (TEXT_ROWS)", exact: true }).click();
    await page.getByRole("tab", { name: "Import", exact: true }).click();
    await page.getByRole("radio", { name: "Text", exact: true }).check();
    await page.getByLabel("Import text").fill(`\uFEFF  ${JSON.stringify(rows)}`);
    await page.getByRole("button", { name: "Apply import" }).click();
    await acknowledgeOperation(page, "Import applied to the draft. Save the draft to keep the changes");
    await page.getByRole("tab", { name: "Data (Form)", exact: true }).click();
    const cells = page.getByRole("article").getByRole("textbox", { name: "body", exact: true });
    const first = cells.first(),
        second = cells.last();
    const documentStart = process.platform === "darwin" ? "Meta+ArrowUp" : "Control+Home";
    await first.focus();
    await first.press(documentStart);
    await first.press("ArrowRight");
    await first.press("Delete");
    await expect(first).toHaveValue("a\nb");
    await second.focus();
    await second.press(documentStart);
    await second.press("ArrowRight");
    await second.press("ArrowRight");
    await second.press("Delete");
    expect.soft(await second.inputValue()).toBe("a\n\nb");
    const saved = await saveDraft(page);
    const savedContent = saved.content;
    if (
        savedContent.kind !== "DATASET" ||
        savedContent.document.schemaVersion !== "2.0" ||
        savedContent.document.source.kind !== "STATIC"
    )
        throw new Error("Expected a static dataset revision");
    const [adjacent, separate] = savedContent.document.source.rows;
    expect.soft(requirePresent(adjacent).values.body).toBe("a\nb");
    const separateBody = requirePresent(separate).values.body;
    if (typeof separateBody !== "string") throw new Error("Expected the retained text cell");
    expect(separateBody.replace(/\r\n?/gu, "\n")).toBe("a\n\nb");
});

test("writes named dataset queries without changing the expected provenance", async ({ page }) => {
    test.setTimeout(240_000);
    const scope = await editorScope(page, `named-queries-${randomUUID()}`);
    const version = await publishWriterDataset(page, scope);
    await page.reload();
    await chooseWorkspace(page, scope.workspaceId);
    const namedCase = await createResource(page, "CASE", "named-case");
    await expect(page.getByLabel("New dataset alias")).toBeVisible();
    await applyDocument(page, {
        kind: "CASE",
        document: {
            schemaVersion: "1.0",
            caseKey: namedCase.key,
            title: "Read",
            kind: "READ",
            roleKey: "reader",
            catalogVersionId: "00000000-0000-4000-8000-000000000000",
            steps: [
                {
                    id: "open",
                    action: "goto",
                    path: "/",
                    afterAssertions: [
                        {
                            id: "match",
                            type: "url",
                            source: "page",
                            operator: "equals",
                            expected: "/",
                            severity: "BLOCK",
                            expectedSource: "policy",
                        },
                    ],
                },
            ],
        },
    });
    await page.getByLabel("New dataset alias").fill("names");
    await selectResourceOption(
        page.getByRole("combobox", { name: "Named dataset version", exact: true }),
        `source-data · v${version.versionNo}`,
    );
    await page.getByRole("button", { name: "Add alias", exact: true }).click();
    await editCaseAssertion(page);
    await selectResourceOption(page.getByLabel("Expected value mode"), "Dataset query");
    await page.getByLabel("Query alias").fill("names");
    await page.getByLabel("Query field").fill("path");
    await saveCaseAssertion(page);
    const saved = (await saveDraft(page)).content;
    if (saved.kind !== "CASE") throw new Error("Expected CASE");
    expect(saved.document.datasetBindings).toEqual({ names: version.id });
    const assertion = requirePresent(requirePresent(requirePresent(saved.document.steps[0]).afterAssertions)[0]);
    expect(assertion).toMatchObject({
        expectedSource: "policy",
        datasetExpected: { alias: "names", op: "field", field: "path" },
    });
    expect(assertion).not.toHaveProperty("expected");
    await editCaseAssertion(page);
    await selectResourceOption(page.getByLabel("Expected value mode"), "Literal value");
    await saveCaseAssertion(page);
    const literal = (await saveDraft(page)).content;
    if (literal.kind !== "CASE") throw new Error("Expected CASE");
    expect(requirePresent(requirePresent(literal.document.steps[0]).afterAssertions)[0]).not.toHaveProperty(
        "datasetExpected",
    );
});

test("edits and previews HTTP datasets", async ({ page }) => {
    test.setTimeout(240_000);
    const scope = await editorScope(page, `remote-form-${randomUUID()}`);
    await closeResourceEditor(page);
    const form = await openResourceCreateForm(page, "DATASET");
    await selectResourceOption(form.getByLabel("Dataset format"), "HTTP table");
    await form.getByLabel("Key", { exact: true }).fill("remote");
    await form.getByLabel("Name", { exact: true }).fill("Remote catalog");
    await form.getByRole("button", { name: "Create resource" }).click();
    await acknowledgeOperation(page, "Resource created");
    const editor = page.getByRole("article");
    await expect(editor.getByLabel("HTTP path")).toHaveValue("/items");
    await selectResourceOption(editor.getByLabel("Pagination", { exact: true }), "Cursor");
    const maxPages = editor.getByRole("spinbutton", { name: "Maximum pages", exact: true });
    await expect(maxPages).not.toHaveAttribute("max", /.+/);
    await expect(maxPages).toHaveValue("");
    await maxPages.fill("1001");
    const paged = await saveDraft(page);
    expect(paged).not.toHaveProperty("httpDatasetMaxPages");
    const draftPath = `/api/v1/workspaces/${scope.workspaceId}/resources/${paged.resourceId}/draft`;
    for (const count of [0, 1.5, -1]) {
        const content = JSON.parse(JSON.stringify(paged.content));
        content.document.source.pagination.maxPages = count;
        const result = await page.request.put(draftPath, {
            headers: scope.headers,
            data: { revision: paged.revision, content },
        });
        expect(result.status()).toBe(422);
    }
    expect(await (await page.request.get(draftPath)).json()).toEqual(paged);
    await selectResourceOption(editor.getByLabel("Pagination", { exact: true }), "No pagination");
    await selectResourceOption(editor.getByLabel("HTTP method"), "POST");
    await selectResourceOption(editor.getByLabel("Body format"), "Raw text");
    await editor.getByLabel("Raw UTF-8 body").fill("雪 +");
    expect((await saveDraft(page)).content.document).toMatchObject({ source: { body: { raw: "雪 +" } } });
    const addPair = async (kind: "form" | "query", value: string) => {
        const label = `Add ${kind} parameter`;
        await editor.getByRole("button", { name: label, exact: true }).click();
        const dialog = page.getByRole("dialog", { name: label, exact: true });
        await dialog.getByRole("textbox", { name: "Name", exact: true }).fill("q");
        await dialog.getByRole("textbox", { name: "Value", exact: true }).fill(value);
        await dialog.getByRole("button", { name: "Apply", exact: true }).click();
    };
    await selectResourceOption(editor.getByLabel("Body format"), "Form");
    await addPair("form", "雪 +");
    expect((await saveDraft(page)).content.document).toMatchObject({
        source: { body: { form: [{ name: "q", value: "雪 +" }] } },
    });
    await selectResourceOption(editor.getByLabel("HTTP method"), "GET");
    // A visible editor alone does not prove the expression can survive schema validation or a reload.
    await selectResourceOption(editor.getByLabel("Authentication mode"), "Signed");
    const editSignature = editor.getByRole("button", { name: "Edit signature input" });
    const sheet = page.getByRole("dialog", { name: "Edit signature input" });
    await editSignature.click();
    await sheet.getByRole("radio", { name: "Join in order", exact: true }).check();
    await sheet.getByLabel("Separator").fill("|");
    const steps = sheet.locator(".vq-signature-step");
    await steps.nth(1).click();
    await selectResourceOption(sheet.getByLabel("Part 1"), "HTTP path");
    await steps.first().click();
    await sheet.getByRole("button", { name: "Add part" }).click();
    await selectResourceOption(sheet.getByLabel("Part 2"), "SHA-256");
    await sheet.getByRole("button", { name: "Apply" }).click();
    await expect(sheet).toBeHidden();
    await expect(page.getByText(/SCHEMA_VIOLATION/)).toHaveCount(0);
    await expect(editor.locator(".vq-signature-value")).toHaveText(
        "Join in order (2) · HTTP path + SHA-256 (Query string)",
    );
    await expect(editor.getByRole("status").filter({ hasText: "Applied to form" })).toBeVisible();
    const signed = (await saveDraft(page)).content;
    expect(signed.document).toMatchObject({
        source: {
            auth: {
                kind: "SIGNED",
                input: {
                    op: "JOIN",
                    separator: "|",
                    parts: [{ op: "PATH" }, { op: "SHA256", input: { op: "QUERY" } }],
                },
            },
        },
    });
    await page.getByRole("tab", { name: "Data (JSON)", exact: true }).click();
    for (const malformed of [[], { op: { code: "", name: "" } }]) {
        const invalid = JSON.stringify(signed, (key, value) => (key === "input" ? malformed : value));
        await replaceEditorJson(page, invalid);
        await page.getByRole("button", { name: "Apply JSON", exact: true }).click();
        await acknowledgeOperation(page, /Invalid signature expression/, "failed");
        await expect(page.getByText(/SCHEMA_VIOLATION|must NOT have additional properties/)).toHaveCount(0);
    }
    await page.getByRole("button", { name: "Discard JSON changes", exact: true }).click();
    await acknowledgeOperation(page, "JSON changes discarded");
    await page.getByRole("tab", { name: "Data (Form)", exact: true }).click();
    // Observe the old registration through the service, independently of Playwright teardown cleanup.
    const list = editor.getByRole("table", { name: "Query parameters", exact: true });
    for (let attempt = 0; attempt < 3; attempt++) {
        await expect(list).toHaveAttribute("aria-busy", "false");
        const queryPage = page.waitForResponse((response) => {
            const url = new URL(response.url());
            return (
                url.pathname.includes("/table-queries/") &&
                url.searchParams.get("rowType") === "query" &&
                url.searchParams.get("q") === "beforeReload" &&
                response.ok()
            );
        });
        await editor.getByRole("searchbox", { name: "Query parameters", exact: true }).fill("beforeReload");
        const previousQuery = (await queryPage).url();
        expect((await page.request.get(previousQuery)).status()).toBe(200);
        await page.reload();
        await expect.poll(async () => (await page.request.get(previousQuery)).status()).toBe(404);
        await expect(
            editor.getByText("Join in order (2) · HTTP path + SHA-256 (Query string)", { exact: true }),
        ).toBeVisible();
        await expect(editor.locator(".vq-http-request-lists").getByRole("alert")).toHaveCount(0);
    }
    await editSignature.click();
    await expect(sheet.getByLabel("Separator")).toHaveValue("|");
    await expect(steps).toHaveCount(4);
    await steps.last().click();
    await expect(sheet.getByRole("combobox", { name: "Input for SHA-256" })).toContainText("Query string");
    await steps.nth(2).click();
    await expect(sheet.getByRole("combobox", { name: "Part 2", exact: true })).toContainText("SHA-256");
    await sheet.getByRole("button", { name: "Cancel" }).click();
    await selectResourceOption(editor.getByLabel("Authentication mode"), "None");
    await addPair("query", "first");
    await addPair("query", "");
    const saved = await saveDraft(page);
    expect(saved.content.kind).toBe("DATASET");
    const response = page.waitForResponse((item) => item.url().endsWith("/http-preview"));
    await editor.getByRole("button", { name: "Preview mapped rows" }).click();
    expect((await response).status()).toBe(422);
    await acknowledgeOperation(page, "Dataset unavailable", "failed");
    const selectVersion = async (name: string, id: string) => {
        const input = editor.getByRole("combobox", { name, exact: true });
        await input.click();
        await input.fill(id);
        await page
            .getByRole("option")
            .filter({ hasText: id.slice(-12) })
            .click();
    };
    const direct = createServer((req, res) => {
        if (req.url !== "/items?q=first&q=" || req.headers.authorization) return res.writeHead(403).end();
        res.writeHead(200, { "Content-Type": "application/json" }).end(
            JSON.stringify({ items: [{ id: "direct", name: "Direct" }] }),
        );
    });
    direct.listen(0, "127.0.0.1");
    await once(direct, "listening");
    const environment = await (async () => {
        try {
            const address = direct.address();
            if (!address || typeof address === "string") throw new Error("Expected a loopback address");
            const { environment } = await planAssets(page, scope, "http://127.0.0.1:" + address.port);
            await selectVersion("Environment version", environment.version.id);
            const directDraft = await saveDraft(page);
            expect(directDraft.content.document).toMatchObject({
                source: { connectionRef: null, environmentVersionId: environment.version.id },
            });
            const result = page.waitForResponse((item) => item.url().endsWith("/http-preview"));
            await editor.getByRole("button", { name: "Preview mapped rows" }).click();
            const ok = await result;
            expect(ok.status(), await ok.text()).toBe(200);
            await acknowledgeOperation(page, "Mapped rows · 1");
            return environment;
        } finally {
            direct.close();
            direct.closeAllConnections();
        }
    })();
    const pub = await withDatasetSource(page, scope, environment.version.id, async (_api, connection, credentialId) => {
        await selectVersion("Connection version", connection);
        await selectResourceOption(editor.getByLabel("Authentication mode"), "Bearer");
        const version = editor.getByRole("combobox", { name: "Credential version", exact: true });
        await expect(version).toBeDisabled();
        const versionRequest = page.waitForRequest((request) => {
            const url = new URL(request.url());
            return (
                url.pathname.endsWith("/credentials") &&
                url.searchParams.get("secretRef") === "browser_catalog" &&
                !url.searchParams.has("distinctRef")
            );
        });
        await selectVersion("Credential reference", "browser_catalog");
        await selectVersion("Credential version", credentialId);
        const filters = new URL((await versionRequest).url()).searchParams;
        expect(filters.get("identityId")).toBe("dataset:" + connection);
        expect(filters.get("revoked")).toBe("false");
        await expect(version).toHaveValue(credentialId.slice(-12));
        const result = page.waitForResponse((item) => item.url().endsWith("/http-preview"));
        await editor.getByRole("button", { name: "Preview mapped rows" }).click();
        const ok = await result;
        expect(ok.status(), await ok.text()).toBe(200);
        await acknowledgeOperation(page, "Mapped rows · 1");
        expect(await ok.text()).not.toContain("browser-only-material");
        await editor.getByRole("button", { name: "Add parameter", exact: true }).click();
        const parameter = page.getByRole("dialog", { name: "Add parameter", exact: true });
        await parameter.getByRole("textbox", { name: "Name", exact: true }).fill("search");
        await parameter.getByRole("button", { name: "Apply", exact: true }).click();
        const bound = await saveDraft(page);
        expect(JSON.stringify(bound)).not.toContain("browser-only-material");
        expect(bound.content.document).toMatchObject({
            source: {
                connectionRef: connection,
                environmentVersionId: environment.version.id,
                auth: { kind: "BEARER", secretRef: "browser_catalog", secretVersionId: credentialId },
                query: [
                    { name: "q", value: "first" },
                    { name: "q", value: "" },
                ],
            },
        });
        const compiler = await managedCompiler(page, scope);
        try {
            return await compiler.publish();
        } finally {
            await compiler.close();
        }
    });
    const { workspaceId: target } = await createWorkspace(page.request, scope.headers, {
        key: `remote-copy-${randomUUID()}`,
        name: "remote-copy",
    });
    const copy = await page.request.post("/api/v1/workspaces/" + target + "/resources/dataset-copies", {
        headers: scope.headers,
        data: {
            sourceWorkspaceId: scope.workspaceId,
            sourceDatasetVersionId: pub.id,
            key: "COPY",
            name: "copy",
        },
    });
    expect(copy.status(), await copy.text()).toBe(201);
    await closeResourceEditor(page);
    await page.reload();
    await chooseWorkspace(page, target);
    await page.getByRole("link", { name: "Manage copy (COPY)", exact: true }).click();
    for (const name of ["Connection version", "Environment version"])
        await expect(editor.getByRole("combobox", { name, exact: true })).toHaveValue("");
    await expect(editor.getByRole("combobox", { name: "Credential version", exact: true })).toHaveValue("");
    const copiedQuery = editor.getByRole("table", { name: "Query parameters", exact: true });
    await expect(copiedQuery.getByRole("row").nth(1)).toContainText("first");
    await closeResourceEditor(page);
    await chooseWorkspace(page, scope.workspaceId);
    const local = await publishWriterDataset(page, scope);
    await page.reload();
    await expect(workspacePicker(page)).toHaveAttribute("data-workspace-id", scope.workspaceId);
    const httpCase = await createResource(page, "CASE", "http-source-arguments");
    const remoteId = pub.id;
    await applyDocument(page, {
        kind: "CASE",
        document: {
            schemaVersion: "1.0",
            caseKey: httpCase.key,
            title: "Sample",
            kind: "READ",
            roleKey: "reader",
            catalogVersionId: "00000000-0000-4000-8000-000000000000",
            datasetBindings: { remote: remoteId },
            steps: [
                {
                    id: "open",
                    action: "goto",
                    path: "/",
                    afterAssertions: [
                        {
                            id: "match",
                            type: "url",
                            source: "page",
                            operator: "equals",
                            severity: "WARN",
                            expectedSource: "catalog",
                            datasetExpected: { op: "field", alias: "remote", key: "one", field: "label" },
                        },
                    ],
                },
            ],
        },
    });
    await editCaseAssertion(page);
    const args = page.getByLabel("HTTP source arguments Field name");
    await args.fill("search");
    await page.getByRole("combobox", { name: "HTTP source arguments Field value", exact: true }).fill("{{data.name}}");
    await page.getByRole("row").filter({ has: args }).getByRole("button", { name: "Add property" }).click();
    await selectResourceOption(page.getByLabel("Query operation"), "contains");
    await saveCaseAssertion(page);
    const stored = (await saveDraft(page)).content;
    expect(stored.document).toMatchObject({
        steps: [
            {
                afterAssertions: [
                    {
                        datasetExpected: {
                            op: "contains",
                            alias: "remote",
                            parameters: { search: "{{data.name}}" },
                        },
                    },
                ],
            },
        ],
    });
    const binding = page.getByRole("combobox", {
        name: "Named dataset version · remote",
        exact: true,
    });
    // Delay the authorized detail read so that an immediate save cannot commit the previous HTTP binding.
    const lookup = `**/resource-version-options/${local.id}`;
    const release = Promise.withResolvers<void>();
    await page.route(lookup, async (route) => {
        await release.promise;
        await route.continue();
    });
    const save = page.getByRole("button", { name: "Save draft", exact: true });
    try {
        await expect(save).toBeEnabled();
        await Promise.all([
            page.waitForRequest(lookup),
            selectResourceOption(binding, `source-data · v${local.versionNo}`),
        ]);
        await expect(save).toBeDisabled();
    } finally {
        release.resolve();
    }
    await expect(save).toBeEnabled();
    await page.unroute(lookup);
    const rebound = (await saveDraft(page)).content;
    if (rebound.kind !== "CASE") throw new Error("Expected CASE");
    expect(rebound.document.datasetBindings).toEqual({ remote: local.id });
    const reboundAssertion = requirePresent(
        requirePresent(requirePresent(rebound.document.steps[0]).afterAssertions)[0],
    );
    expect(reboundAssertion).toHaveProperty("datasetExpected.alias", "remote");
    expect(reboundAssertion).not.toHaveProperty("datasetExpected.parameters");
});

test("dataset field writes stop at 100 characters without shortening row keys", async ({ page }) => {
    test.setTimeout(120_000);
    const { workspaceId, headers } = await editorScope(page, `field-limit-${randomUUID()}`);
    const base = `/api/v1/workspaces/${workspaceId}/resources`;
    const key = "R".repeat(160);
    const valid = "a".repeat(100);
    const invalid = valid + "a";
    const content = (name: string) => ({
        kind: "DATASET",
        document: {
            schemaVersion: "2.0",
            shape: "TABLE",
            fields: { [name]: { type: "string", required: true, nullable: false } },
            source: { kind: "STATIC", rows: [{ key, values: { [name]: "Original" } }] },
        },
    });
    const created = await page.request.post(base, {
        headers,
        data: { kind: "DATASET", name: "Limits", key: "FIELD_LIMIT", content: content("label") },
    });
    expect(created.status(), await created.text()).toBe(201);
    const { id } = await created.json();
    await page.goto(`/resources/datasets/${id}?workspaceId=${workspaceId}`);
    await page.getByRole("tab", { name: "Data (JSON)", exact: true }).click();
    await replaceEditorJson(page, JSON.stringify(content(invalid)));
    await page.getByRole("button", { name: "Apply JSON", exact: true }).click();
    await acknowledgeOperation(page, /100 characters/, "failed");
    await page.getByRole("button", { name: "Discard JSON changes", exact: true }).click();
    await acknowledgeOperation(page, "JSON changes discarded");
    await page.getByRole("tab", { name: "Import", exact: true }).click();
    await page.getByRole("radio", { name: "Text", exact: true }).check();
    await page.getByLabel("Import text").fill(`key,${invalid}\nfirst,changed`);
    await expect(page.getByRole("tabpanel", { name: "Import", exact: true }).getByRole("alert")).toContainText(
        "1 · " + invalid + " · Field name exceeds 100",
    );
    await expect(page.getByRole("button", { name: "Apply import" })).toBeDisabled();
    await page.getByRole("tab", { name: "Data (Form)", exact: true }).click();
    await page.getByRole("button", { name: "Edit field", exact: true }).click();
    const editing = page.getByRole("dialog", { name: "Edit field", exact: true });
    const name = editing.getByRole("textbox", { name: "Field name", exact: true });
    const apply = editing.getByRole("button", { name: "Apply", exact: true });
    await name.fill(invalid);
    await expect(editing.getByRole("alert")).toContainText("100 characters");
    await expect(apply).toBeDisabled();
    expect((await (await page.request.get(base + "/" + id + "/draft")).json()).revision).toBe(1);
    await name.fill(valid);
    await apply.click();
    const draft = await saveDraft(page);
    expect(draft.revision).toBe(2);
    expect(draft.content).toEqual(content(valid));
});

test("authentication settings pin script login controls and a separate callback", async ({ page }) => {
    const { workspaceId, headers } = await editorScope(page, `login-${randomUUID()}`);
    await page.goto(`/workspaces?tab=auth-credentials&workspaceId=${workspaceId}`);
    const panel = page.getByRole("tabpanel", { name: "Authentication adapters", exact: true });
    const choose = async (name: string, option: string) => {
        await panel.getByRole("combobox", { name, exact: true }).click();
        await page.getByRole("option", { name: option, exact: true }).click();
    };
    await choose("Type", "BROWSER_SSO");
    await choose("Submission mode", "Script submission");
    await choose("Username locator", "Placeholder");
    await choose("Password locator", "Element ID");
    await choose("Submit locator", "Element ID");
    for (const [name, value] of [
        ["Protected entry path", "/start"],
        ["IdP origin", "https://login.test"],
        ["IdP sign-in page path", "/login"],
        ["IdP form submission path", "/session"],
        ["Application callback path", "/return"],
        ["Callback origin", "https://bridge.test"],
        ["Landing path", "/home"],
        ["Username locator value", "Account"],
        ["Password locator value", "pass"],
        ["Submit locator value", "send"],
        ["Challenge values", "code, second"],
    ] as const)
        await panel.getByRole("textbox", { name, exact: true }).fill(value);
    const path = `/api/v1/workspaces/${workspaceId}/auth-adapters`;
    const saved = page.waitForResponse((r) => new URL(r.url()).pathname === path && r.request().method() === "POST");
    await panel.getByRole("button", { name: "Create adapter version", exact: true }).click();
    const response = await saved;
    expect(response.status()).toBe(201);
    const { configuration } = await response.json();
    expect(configuration).toMatchObject({
        submitMode: "SCRIPT",
        callbackOrigin: "https://bridge.test",
        landingPath: "/home",
        usernameLocator: { by: "placeholder", value: "Account" },
        passwordLocator: { by: "id", value: "pass" },
        submitLocator: { by: "id", value: "send" },
        challengeLocators: [
            { by: "id", value: "code" },
            { by: "id", value: "second" },
        ],
    });
    expect(configuration).not.toHaveProperty("usernameLabel");
    for (const invalid of [
        { submitName: "Extra" },
        { submitLocator: { by: "css", value: "*" } },
        { landingPath: undefined },
        { callbackOrigin: "http://bridge.test" },
        { submitMode: "UNKNOWN" },
    ]) {
        const rejected = await page.request.post(path, {
            headers,
            data: { configuration: { ...configuration, ...invalid } },
        });
        expect(rejected.status()).toBe(422);
    }
    expect((await (await page.request.get(path, { headers })).json()).total).toBe(1);
    await page.getByRole("dialog", { name: "Operation succeeded" }).getByRole("button", { name: "OK" }).click();
    await panel.getByRole("button", { name: /Adapter details for/ }).click();
    const details = page.getByRole("dialog", { name: "Authentication adapter details" });
    await expect(details.getByText("https://bridge.test", { exact: true })).toBeVisible();
    await expect(details.getByText("Element ID · send", { exact: true })).toBeVisible();
});
