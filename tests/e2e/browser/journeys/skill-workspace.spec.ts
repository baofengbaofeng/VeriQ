import { strToU8, zipSync } from "fflate";
import { createWorkspace } from "../support/control-session";
import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { test, editorScope, acknowledgeOperation } from "../support/editor-fixture";
import { installed } from "../support/install-console";
import { chooseWorkspace } from "../support/console-controls";

test("private skill upload, workspace sharing and versioned Agent defaults", async ({ page, baseURL }) => {
    test.setTimeout(120_000);
    await installed(page, baseURL);
    const { workspaceId, headers } = await editorScope(page, "skill-" + randomUUID(), "/account");
    const code = "SKILL_" + randomUUID().replaceAll("-", "").toUpperCase();
    const path = "/api/v1/workspaces/" + workspaceId;
    const skills = "/api/v1/account/skills";
    const copy = {
        name: "Order checks " + code.slice(-12),
        code,
        format: "MD",
        description: "Check order totals",
        content: Buffer.from("Verify the total").toString("base64"),
        revision: 0,
    };
    for (const changes of [
        { code: code.toLowerCase() },
        { format: "ZIP" },
        {
            format: "ZIP",
            content: Buffer.from(
                zipSync({ "SKILL.md": strToU8("Example"), "assets/icon.svg.exe": strToU8("unsupported") }),
            ).toString("base64"),
        },
        { name: " " },
        { path: "test" },
        { revision: -1 },
    ]) {
        const denied = await page.request.post(skills, { headers, data: { ...copy, ...changes } });
        expect(denied.status()).toBe(422);
    }
    expect((await (await page.request.get(skills + "?q=" + code)).json()).total).toBe(0);
    await page.getByRole("tab", { name: "My skills" }).click();
    await page.getByRole("button", { name: "Upload skill" }).click();
    const dialog = page.getByRole("dialog", { name: "Upload skill" });
    const dropzone = dialog.getByRole("button", { name: "Browse file" });
    await expect(dropzone).toHaveCSS("border-style", "dashed");
    await expect(dropzone.locator("strong")).toHaveCSS("font-size", "12px");
    await expect(dropzone.locator("strong")).toHaveCSS("font-weight", "600");
    const nameBox = await dialog.locator('[name="name"]').boundingBox();
    const codeBox = await dialog.locator('[name="code"]').boundingBox();
    expect(nameBox?.y).toEqual(codeBox?.y);
    for (const field of ["name", "code", "description"]) {
        await expect(dialog.locator(`[name="${field}"]`)).toHaveAccessibleDescription(/\S+/);
    }
    await dialog.locator('[name="name"]').fill(copy.name);
    await dialog.locator('[name="code"]').fill(code.toLowerCase());
    await expect(dialog.locator('[name="code"]')).toHaveValue(code);
    await dialog.locator('[name="description"]').fill(copy.description);
    await dialog.getByRole("button", { name: "Upload", exact: true }).click();
    await expect(dropzone).toBeFocused();
    await expect(dropzone).toHaveAccessibleDescription(/nonempty Markdown or ZIP/);
    await dialog.locator('input[type="file"]').setInputFiles({
        name: "empty.md",
        mimeType: "text/markdown",
        buffer: Buffer.alloc(0),
    });
    await expect(dropzone).toHaveAttribute("aria-invalid", "true");
    await dialog
        .locator('input[type="file"]')
        .setInputFiles({ name: "orders.md", mimeType: "text/markdown", buffer: Buffer.from("Verify the total") });
    await expect(dropzone.getByText("orders.md", { exact: true })).toHaveCSS("font-weight", "400");
    await expect(dropzone).not.toHaveAttribute("aria-invalid", "true");
    await expect(dialog.getByRole("button", { name: "Upload", exact: true })).toHaveCSS("font-weight", "400");
    const uploaded = page.waitForResponse((r) => r.url().endsWith(skills) && r.request().method() === "POST");
    await dialog.getByRole("button", { name: "Upload", exact: true }).click();
    const response = await uploaded;
    expect(response.status(), await response.text()).toBe(200);
    const { versionId } = await response.json();
    const row = page.getByRole("row").filter({ hasText: code });
    const personal = async (q: string) =>
        (await (await page.request.get(skills + "?workspace=" + workspaceId + "&q=" + q)).json()).items;
    const managed = async () => (await (await page.request.get(path + "/skills?manage=true&q=" + code)).json()).items;
    const [first] = await personal(code);
    expect(first.isLatest).toBe(true);
    expect(first).not.toHaveProperty("hasGrant");
    expect((await managed())[0].hasGrant).toBe(false);
    const access = path + "/skills/" + versionId + "/access";
    expect((await page.request.post(access, { headers, data: { action: "DISABLE" } })).status()).toBe(404);
    expect((await managed())[0].hasGrant).toBe(false);
    const sharing = row.getByRole("button", { name: /^(Share|Unshare)$/ });
    const toggleSharing = async (from: string, to: string) => {
        await expect(sharing).toHaveCount(1);
        await expect(sharing).toHaveAccessibleName(from);
        await expect(sharing.locator("svg")).toBeVisible();
        const before = await sharing.boundingBox();
        const changed = page.waitForResponse((r) => r.url().endsWith("/skills/" + versionId + "/access"));
        await sharing.click();
        expect((await changed).status()).toBe(200);
        await expect(sharing).toHaveAccessibleName(to);
        expect((await sharing.boundingBox())?.x).toEqual(before?.x);
        expect((await personal(code))[0].shared).toBe(to === "Unshare");
    };
    await toggleSharing("Share", "Unshare");
    await toggleSharing("Unshare", "Share");
    await toggleSharing("Share", "Unshare");
    expect((await managed())[0].hasGrant).toBe(true);
    const newer = await page.request.post(skills, { headers, data: { ...copy, revision: 1, name: "Revision two" } });
    expect(newer.status()).toBe(200);
    expect(
        (await personal(encodeURIComponent(copy.name))).find((v: { versionId: string }) => v.versionId === versionId)
            .isLatest,
    ).toBe(false);
    await page.getByRole("searchbox", { name: "Search by name or code" }).fill(copy.name);
    await expect(row.getByRole("button", { name: "New version" })).toHaveCount(0);
    await expect(row.getByRole("button", { name: "Delete" })).toHaveCount(0);
    await expect(row.getByRole("button", { name: "View" })).toBeEnabled();
    const change = (revision: number) =>
        page.request.put(skills + "/" + first.skillId, { headers, data: { action: "DELETE", revision } });
    expect((await change(1)).status()).toBe(409);
    const visible = (await (await page.request.get(path + "/skills?q=" + code)).json()).items;
    const choices = await page.request.get(path + "/skills?all=true&q=" + code);
    expect(choices.status()).toBe(200);
    expect((await choices.json()).items).toEqual(visible);
    expect((await page.request.get(path + "/skills?all=true&size=10")).status()).toBe(422);
    for (const item of visible) {
        expect(item).not.toHaveProperty("isLatest");
        expect(item).not.toHaveProperty("hasGrant");
    }
    const preview = await page.request.get(path + "/skills/" + versionId);
    expect((await preview.json()).files["SKILL.md"]).toBe("Verify the total");
    await page.goto("/workspaces?tab=agent-settings");
    await chooseWorkspace(page, workspaceId);
    const profile = path + "/agent/profile";
    const original = await (await page.request.get(profile)).json();
    const update = await page.request.put(profile, {
        headers,
        data: { ...original, name: " ", defaultSkills: [versionId] },
    });
    expect(update.status()).toBe(422);
    expect(await (await page.request.get(profile)).json()).toEqual(original);
    await expect(page.getByRole("textbox", { name: /Agent name/ })).toHaveCount(0);
    await page.getByRole("textbox", { name: /Role and responsibilities/ }).fill("Order analyst");
    await page.getByRole("textbox", { name: /Default prompt/ }).fill("Verify order totals");
    const privateRow = page.getByRole("row").filter({ hasText: code }).filter({ hasText: "Revision two" });
    await expect(privateRow).toBeVisible();
    await expect(privateRow.getByRole("button", { name: "Disable" })).toHaveCount(0);
    await page
        .getByRole("row")
        .filter({ hasText: code })
        .filter({ hasText: copy.name })
        .getByRole("button", { name: "Select", exact: true })
        .click();
    await page.getByRole("button", { name: "Save Agent settings", exact: true }).click();
    await acknowledgeOperation(page, "Agent settings saved");
    const saved = await (await page.request.get(profile)).json();
    expect(saved).toMatchObject({
        name: original.name,
        definition: "Order analyst",
        prompt: "Verify order totals",
        defaultSkills: [versionId],
        revision: 1,
    });
    expect((await page.request.put(profile, { headers, data: original })).status()).toBe(409);
    expect(await (await page.request.get(profile)).json()).toEqual(saved);
    await page.reload();
    await expect(page.getByRole("textbox", { name: /Role and responsibilities/ })).toHaveValue("Order analyst");
    expect((await change(2)).status()).toBe(200);
    await page.reload();
    await expect(page.getByRole("row").filter({ hasText: code })).toHaveCount(0);
    await page.getByRole("button", { name: "Remove default " + versionId }).click();
    await page.getByRole("button", { name: "Save Agent settings", exact: true }).click();
    await acknowledgeOperation(page, "Agent settings saved");
    expect((await (await page.request.get(profile)).json()).defaultSkills).toEqual([]);
});

test("skill collection imports are private, atomic and document-only", async ({ page, baseURL }) => {
    await installed(page, baseURL);
    const { workspaceId, headers } = await editorScope(page, "collection-" + randomUUID(), "/account");
    const code = "SET_" + randomUUID().replaceAll("-", "").toUpperCase();
    const api = "/api/v1/account/skills";
    const path = "/api/v1/workspaces/" + workspaceId + "/skills/";
    const archive = zipSync({
        "release/.github/workflows/test.yml": strToU8("ignored"),
        "release/hooks/start.sh": strToU8("ignored"),
        "release/skills/first/SKILL.md": strToU8("Use references/sample.md"),
        "release/skills/first/references/sample.md": strToU8("only first"),
        "release/skills/first/scripts/test.py": strToU8("ignored"),
        "release/skills/second/SKILL.md": strToU8("second"),
    });
    const payload = {
        code,
        name: "Examples",
        description: "",
        format: "ZIP",
        revision: 0,
        content: Buffer.from(archive).toString("base64"),
    };
    const list = async (prefix: string) => (await (await page.request.get(api + "?q=" + prefix)).json()).items;
    const conflict = code + "X";
    const existing = await page.request.post(api, {
        headers,
        data: {
            ...payload,
            code: conflict + "_SECOND",
            format: "MD",
            content: Buffer.from("existing").toString("base64"),
        },
    });
    expect(existing.status()).toBe(200);
    const rejected = await page.request.post(api, { headers, data: { ...payload, code: conflict } });
    expect(rejected.status()).toBe(409);
    expect(await list(conflict + "_FIRST")).toHaveLength(0);
    expect(await list(conflict + "_SECOND")).toHaveLength(1);
    for (const data of [
        { ...payload, revision: 1 },
        {
            ...payload,
            content: Buffer.from(
                zipSync({ "skills/one/SKILL.md": strToU8("one"), "skills/two/SKILL.md": strToU8(" ") }),
            ).toString("base64"),
        },
    ]) {
        expect((await page.request.post(api, { headers, data })).status()).toBe(422);
        expect(await list(code + "_")).toHaveLength(0);
    }
    await page.getByRole("tab", { name: "My skills" }).click();
    await page.getByRole("button", { name: "Upload skill" }).click();
    const dialog = page.getByRole("dialog", { name: "Upload skill" });
    await dialog.locator('[name="name"]').fill(payload.name);
    await dialog.locator('[name="code"]').fill(code);
    await dialog
        .locator('input[type="file"]')
        .setInputFiles({ name: "release.zip", mimeType: "application/zip", buffer: Buffer.from(archive) });
    await dialog.getByRole("button", { name: "Upload", exact: true }).click();
    await acknowledgeOperation(page, "Imported 2 private document skills");
    const rows = await list(code + "_");
    expect(rows).toHaveLength(2);
    for (const row of rows) {
        expect(row).toMatchObject({ mine: true, scripted: false, shared: false, revision: 1 });
        const preview = await (await page.request.get(path + row.versionId)).json();
        expect(preview.files).toEqual(
            row.code === code + "_FIRST"
                ? { "SKILL.md": "Use references/sample.md", "references/sample.md": "only first" }
                : { "SKILL.md": "second" },
        );
        expect(
            (
                await page.request.post(path + row.versionId + "/execute", {
                    headers,
                    data: { script: "scripts/test.py", input: "" },
                })
            ).status(),
        ).toBe(422);
    }
});

test("script approval stays in one workspace and ends on withdrawal", async ({ page, baseURL }) => {
    await installed(page, baseURL);
    const { workspaceId, headers } = await editorScope(page, "request-" + randomUUID(), "/account");
    const other = await createWorkspace(page.request, headers, { key: "second-" + randomUUID(), name: "Other" });
    const code = "PY_" + randomUUID().replaceAll("-", "").toUpperCase();
    const script = "scripts/check.py";
    const icon = "assets/icon.svg";
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"/>';
    const source = "#".repeat(8200) + "\nprint('review the end')";
    const content = Buffer.from(
        zipSync({ "SKILL.md": strToU8("Example"), [script]: strToU8(source), [icon]: strToU8(svg) }, { level: 0 }),
    ).toString("base64");
    const saved = await page.request.post("/api/v1/account/skills", {
        headers,
        data: { code, name: "Script", description: "", format: "ZIP", content, revision: 0 },
    });
    expect(saved.status()).toBe(200);
    const { versionId } = await saved.json();
    const url = (w: string) => "/api/v1/workspaces/" + w + "/skills/" + versionId;
    const access = (w: string, action: string) => page.request.post(url(w) + "/access", { headers, data: { action } });
    const execute = (w: string) => page.request.post(url(w) + "/execute", { headers, data: { script, input: "" } });
    expect((await execute(workspaceId)).status()).toBe(403);
    expect((await access(workspaceId, "REQUEST")).status()).toBe(200);
    expect((await (await page.request.get(url(workspaceId))).json()).files[script]).toEqual(source);
    const image = await page.request.get(url(workspaceId) + "?file=" + encodeURIComponent(icon));
    expect((await image.json()).base64).toBe(Buffer.from(svg).toString("base64"));
    expect((await access(workspaceId, "APPROVE")).status()).toBe(200);
    expect((await execute(other.workspaceId)).status()).toBe(403);
    expect((await access(workspaceId, "UNSHARE")).status()).toBe(200);
    expect((await access(workspaceId, "APPROVE")).status()).toBe(404);
    expect((await execute(workspaceId)).status()).toBe(403);
});
