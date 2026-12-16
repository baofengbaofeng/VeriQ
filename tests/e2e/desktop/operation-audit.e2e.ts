import { requirePresent } from "../../../packages/contracts/src/required.ts";
import { test, expect, _electron } from "../../../apps/desktop/tests/fixtures";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { PlatformComponents } from "@veriq/contracts";
import { startOAuthIssuer } from "../../../apps/desktop/tests/support/oauth-issuer";

type S = PlatformComponents["schemas"];
const workspaceId = "c4f7e86d-fb3b-4cb2-bc71-1c2e6912272c";
const requestId = "70bc3123-115c-44ee-9fa2-20a07da4960c";
const employeeId = "11111111-1111-4111-8111-111111111111";
const permissions = ["view", "edit", "ownership", "manage_role_policy", "read_audit"];
const workspace = {
    id: workspaceId,
    key: "native-audit",
    name: "Native audit",
    role: "OWNER",
    archived: false,
    createdAt: "2026-01-01T00:00:00Z",
    permissions,
};

test("native audit keeps an unconfirmed event and resends it after host restart", async () => {
    test.setTimeout(120_000);
    const batches: S["DesktopAuditEvent"][][] = [];
    const received = new Map<string, S["DesktopAuditEvent"]>();
    let acknowledge = false;
    const defaults: S["WorkspaceRolePolicy"]["defaults"] = {
        OWNER: permissions,
        ADMIN: ["view", "edit"],
        EDITOR: ["view", "edit"],
        EXECUTOR: ["view"],
        VIEWER: ["view"],
    };
    let policy: S["WorkspaceRolePolicy"] = {
        version: 1,
        roles: defaults,
        defaults,
        permissions,
        ownerFixed: ["view", "ownership", "manage_role_policy"],
    };
    const base = "/api/v1/workspaces/" + workspaceId;
    const issuer = await startOAuthIssuer("normal", async (request, response, url) => {
        const path = url.pathname;
        if (path !== "/api/v1/audit/desktop-events" && path !== "/api/v1/workspaces" && !path.startsWith(base))
            return false;
        expect(request.headers.authorization).toBe("Bearer access-refreshed");
        expect(request.headers.cookie).toBeUndefined();
        const reply = (data: unknown) => response.end(JSON.stringify({ data, requestId }));
        const page = (items: unknown[]) => ({
            items,
            page: 1,
            size: 25,
            total: items.length,
            totalPages: items.length ? 1 : 0,
        });
        if (path === "/api/v1/audit/desktop-events") {
            expect(request.method).toBe("POST");
            const body = await request.toArray();
            const { events } = JSON.parse(Buffer.concat(body).toString()) as S["DesktopAuditBatch"];
            for (const event of events) {
                expect(Object.keys(event).sort()).toEqual(["action", "id", "occurredAt", "outcome"]);
                const existing = received.get(event.id);
                if (existing) expect(event).toEqual(existing);
                received.set(event.id, event);
            }
            batches.push(events);
            // The workspace directory selects the first authorized workspace at sign-in.
            // Simulate a lost acknowledgement for the configure event, after that initial batch.
            if (!acknowledge && events.some(({ action }) => action === "configure")) {
                response.writeHead(503).end();
                return true;
            }
            reply({ accepted: events.map((item) => item.id) });
        } else if (path === "/api/v1/workspaces") reply(page([workspace]));
        else if (path === base) reply(workspace);
        else if (path === base + "/role-policy") {
            if (request.method === "PUT") {
                const { version, roles } = JSON.parse(
                    Buffer.concat(await request.toArray()).toString(),
                ) as S["WorkspaceRolePolicyWrite"];
                expect(version).toBe(policy.version);
                policy = { ...policy, version: version + 1, roles };
            }
            reply(policy);
        } else if (path === base + "/runs") reply(page([]));
        else if (path === base + "/audit") {
            reply({
                ...page([
                    {
                        id: requestId,
                        actorId: employeeId,
                        targetId: null,
                        action: "workspace.role_policy_updated",
                        createdAt: "2026-01-01T00:00:00Z",
                        source: "domain",
                        outcome: "success",
                        workspaceId,
                    },
                ]),
                daily: [{ date: "2026-01-01", count: 1 }],
            });
        } else return false;
        return true;
    });
    const profile = await mkdtemp(join(tmpdir(), "veriq-native-audit-"));
    let app: Awaited<ReturnType<typeof _electron.launch>> | undefined;
    async function launch() {
        app = await _electron.launch({
            args: [resolve("out-source/main/index.js")],
            executablePath: process.env.VERIQ_TEST_ELECTRON,
            chromiumSandbox: true,
            env: { ...process.env, VERIQ_DESKTOP_PROFILE: profile, VERIQ_SOURCE_CONTROL_ORIGIN: issuer.origin },
        });
        await app.evaluate(({ shell }) => {
            shell.openExternal = async (url: string) => {
                await fetch(url);
            };
        });
        return app.firstWindow();
    }
    async function signIn(window: Awaited<ReturnType<typeof launch>>) {
        await window.getByLabel("语言 / Language").selectOption("en");
        await window.getByRole("button", { name: "Sign in with browser", exact: true }).click();
        const feedback = window.getByRole("dialog");
        await expect(feedback).toContainText("Signed in", { timeout: 30_000 });
        await feedback.getByRole("button", { name: "OK", exact: true }).click();
        await expect
            .poll(async () => (await window.evaluate(() => window.veriq.state())).user?.user.id)
            .toBe(employeeId);
        await window.getByRole("button", { name: "Desktop tools" }).click();
    }
    try {
        let window = await launch();
        await expect.poll(() => window.evaluate(() => innerWidth)).toBe(1280);
        await expect(window.evaluate(() => window.veriq.local({ operation: "operationAuditPage" }))).rejects.toThrow(
            "AUTHENTICATION_REQUIRED",
        );
        await signIn(window);
        await expect
            .poll(() => window.evaluate(() => window.veriq.local({ operation: "operationAuditPage" })))
            .toMatchObject({ items: expect.not.arrayContaining([expect.objectContaining({ delivery: "pending" })]) });
        await window.evaluate((origin) => window.veriq.configure(origin, ""), issuer.origin);
        await expect.poll(() => batches.flat().find(({ action }) => action === "configure")).toBeDefined();
        const original = requirePresent(batches.flat().find(({ action }) => action === "configure"));
        await window.getByRole("button", { name: "Reports & history", exact: true }).click();
        await window.getByText("Local operation audit", { exact: true }).click();
        await window.getByRole("searchbox", { name: "Search audit operations" }).fill("configure");
        let table = window.getByRole("table", { name: "Local operation audit" });
        await expect(table.getByRole("cell", { name: "Pending delivery", exact: true })).toBeVisible();
        await expect(table.getByRole("columnheader", { name: "Line number", exact: true })).toHaveCSS(
            "position",
            "sticky",
        );
        await expect(table.getByRole("columnheader", { name: "Time (UTC)", exact: true })).toHaveCSS(
            "position",
            "sticky",
        );
        await expect(table.getByRole("columnheader", { name: "Delivery", exact: true })).toHaveCSS(
            "position",
            "static",
        );
        const body = table.locator("tbody");
        const rowHeight = await body.evaluate((element) => element.getBoundingClientRect().height);
        const search = window.getByRole("searchbox", { name: "Search audit operations" });
        await search.fill("unmatched-audit-action");
        await expect(table.getByRole("cell", { name: "No matching audit entries", exact: true })).toBeVisible();
        expect(await body.evaluate((element) => element.getBoundingClientRect().height)).toBeCloseTo(rowHeight);
        await search.fill("configure");
        expect(
            await window.evaluate(() =>
                window.veriq.local({ operation: "operationAuditPage", query: { q: "configure", page: 3, size: 1 } }),
            ),
        ).toMatchObject({ page: 3, size: 1, total: 1, totalPages: 1, items: [] });
        await expect(
            window.evaluate(() =>
                Reflect.apply(window.veriq.local, undefined, [
                    { operation: "operationAuditPage", userId: "foreign-member" },
                ]),
            ),
        ).rejects.toThrow("IPC_PAYLOAD_INVALID");
        await requirePresent(app).close();
        app = undefined;

        const attempts = batches.flat().filter(({ id }) => id === original.id).length;
        acknowledge = true;
        window = await launch();
        await signIn(window);
        await requirePresent(app).evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1000, 650));
        await expect.poll(() => window.evaluate(() => innerWidth)).toBe(1000);
        await window.getByRole("button", { name: "Reports & history", exact: true }).click();
        await window.getByText("Local operation audit", { exact: true }).press("Enter");
        await expect.poll(() => batches.flat().filter(({ id }) => id === original.id).length).toBe(attempts + 1);
        expect([...received.values()].filter(({ action }) => action === "configure")).toEqual([original]);
        await expect
            .poll(async () => {
                const scoped = (await window.evaluate(() =>
                    window.veriq.local({ operation: "operationAuditPage", query: { q: "configure" } }),
                )) as { items: { id: string; delivery: string }[] };
                return scoped.items.find(({ id }) => id === original.id)?.delivery;
            })
            .toBe("delivered");
        await window.getByRole("searchbox", { name: "Search audit operations" }).fill("configure");
        table = window.getByRole("table", { name: "Local operation audit" });
        await expect(table.getByRole("cell", { name: "Delivered", exact: true })).toBeVisible();

        await window.getByRole("button", { name: "Overview", exact: true }).click();
        await window
            .getByRole("combobox", { name: "平台工作区 / Platform workspace", exact: true })
            .selectOption(workspaceId);
        await window.getByRole("button", { name: "Desktop settings", exact: true }).click();
        await window.getByRole("button", { name: "Workspace", exact: true }).click();
        await window.getByText("Role permissions", { exact: true }).press("Enter");
        const permissionsGroup = window.getByRole("group", { name: "Owner", exact: true });
        await expect(permissionsGroup.getByRole("heading", { name: "Resources and execution" })).toBeVisible();
        await expect(permissionsGroup).toHaveCSS("border-top-width", "0px");
        const insets = await permissionsGroup.evaluate((fieldset) => {
            const form = fieldset.closest("form");
            if (!form) throw new Error("Expected the permissions form");
            const styles = getComputedStyle(form);
            const frame = form.getBoundingClientRect();
            const bounds = fieldset.getBoundingClientRect();
            return [
                bounds.left - frame.left - parseFloat(styles.borderLeftWidth) - parseFloat(styles.paddingLeft),
                frame.right - bounds.right - parseFloat(styles.borderRightWidth) - parseFloat(styles.paddingRight),
            ];
        });
        for (const inset of insets) expect(Math.abs(inset)).toBeLessThanOrEqual(1);
        await expect(window.getByRole("heading", { name: "Role permissions", exact: true })).toHaveCount(0);
        const roleTabs = window.getByRole("tablist", { name: "Role", exact: true });
        await expect(roleTabs.getByRole("tab")).toHaveCount(5);
        await roleTabs.getByRole("tab", { name: "Owner", exact: true }).press("End");
        const viewer = roleTabs.getByRole("tab", { name: "Viewer", exact: true });
        await expect(viewer).toBeFocused();
        await viewer.press("Enter");
        await expect(viewer).toHaveAttribute("aria-selected", "true");
        const edit = window
            .getByRole("tabpanel", { name: "Viewer", exact: true })
            .getByRole("checkbox", { name: "Edit Workspace resources", exact: true });
        await edit.press("Space");
        await expect(edit).toBeChecked();
        expect(await window.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1000);
        await window.getByRole("button", { name: "Save permissions", exact: true }).click();
        const saved = window.getByRole("dialog", { name: "Operation succeeded", exact: true });
        await expect(saved.getByText("Role permissions saved", { exact: true })).toBeVisible();
        await saved.getByRole("button", { name: "OK", exact: true }).click();
        expect(policy.roles.VIEWER).toContain("edit");
        await window
            .getByRole("dialog", { name: "Desktop settings" })
            .getByRole("button", { name: "Close", exact: true })
            .click();

        await window.getByRole("button", { name: "Reports & history", exact: true }).click();
        await window.getByText("Workspace audit", { exact: true }).click();
        await window.getByText("Open operation audit", { exact: true }).click();
        await expect(
            window
                .getByRole("table", { name: "Operation audit", exact: true })
                .getByRole("cell", { name: "workspace.role_policy_updated", exact: true }),
        ).toBeVisible();
        const trend = window.getByRole("region", { name: "Audit activity", exact: true });
        await expect(trend.locator(".recharts-responsive-container")).toHaveCSS("height", "250px");
        await expect(trend.locator("svg.recharts-surface").first()).toBeVisible();
        expect(await window.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1000);
    } finally {
        try {
            await app?.close();
        } finally {
            await issuer.close();
            await rm(profile, { recursive: true, force: true });
        }
    }
});
