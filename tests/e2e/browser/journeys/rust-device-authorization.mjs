// A synthetic client uses only the enrollment HTTP protocol. No Agent, device store or OS identity is involved.
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createWorkspace, currentSession } from "../support/control-session.ts";

const { chromium, expect } = createRequire(resolve("apps/web/package.json"))("@playwright/test");
const { VERIQ_A: web, VERIQ_B: peer, VERIQ_ADMIN_PASSWORD: password } = process.env;
for (const origin of [web, peer]) assert.ok(/^http:\/\/127\.0\.0\.1:\d+$/.test(origin));
assert.notEqual(web, peer);
assert.ok(password && /\/veriq_[a-z0-9_]*test$/.test(process.env.VERIQ_DATABASE_URL));
const runtime = "/api/v1/runtime/";
const enrollment = runtime + "enrollments";
const button = (root, name) => root.getByRole("button", { name, exact: true });
let phase = "launch browser";

function checkStatus(path, actual, expected) {
    const route = path.replace(/^enrollments\/[^/]+\/approve$/, "enrollments/:id/approve");
    console.log("Device authorization HTTP", path === "self" ? "GET" : "POST", runtime + route, actual);
    assert.equal(actual, expected);
}

// Keep the client's private polling code and bearer token outside the browser's cookie jar and storage.
async function client(server, path, status, data, token) {
    const response = await fetch(server + runtime + path, {
        method: data ? "POST" : "GET",
        headers: {
            ...(data ? { "content-type": "application/json" } : {}),
            ...(token ? { authorization: "Bearer " + token } : {}),
        },
        body: JSON.stringify(data),
        redirect: "error",
        signal: AbortSignal.timeout(15000),
    });
    checkStatus(path, response.status, status);
    const result = await response.json();
    if (path !== "enrollments/poll" || status !== 200) assert.ok(!Object.hasOwn(result, "deviceToken"));
    return result;
}

async function verify(page) {
    phase = "sign in and create an isolated workspace";
    await page.goto("/login");
    await page.getByRole("textbox", { name: "Email" }).fill("admin@example.test");
    await page.getByLabel("Password").fill(password);
    await button(page, "Sign in").click();
    await expect(page.locator(".vq-account-sessions-table .vq-account-session-current")).toBeVisible({
        timeout: 15000,
    });
    const { user, headers } = await currentSession(page.request);
    // Earlier journeys can persist Chinese for this shared test administrator.
    // Browser locale cannot override the account language after a new login.
    if ((await page.locator("html").getAttribute("lang")) !== "en") {
        const language = await page.request.patch("/api/v1/account/preferences", {
            headers,
            data: { language: "en" },
        });
        assert.equal(language.status(), 200);
    }
    const { workspaceId, key } = await createWorkspace(page.request, headers, {
        key: "device_" + randomUUID(),
        name: "Device authorization",
    });
    const directory = "/api/v1/workspaces/" + workspaceId + "/devices";
    async function devices(total, includeRevoked = true) {
        const response = await page.request.get(directory, { params: { includeRevoked } });
        assert.equal(response.status(), 200);
        const result = await response.json();
        assert.equal(result.total, total);
        assert.equal(result.items.length, total);
        return result.items[0];
    }

    phase = "request a challenge on the second API";
    const name = "Browser authorization fixture";
    const capabilities = { os: "linux", arch: "x64", engineVersion: "0.1.0", browsers: ["chromium"] };
    await client(peer, "enrollments", 422, { name, capabilities, workspaceId });
    const challenge = await client(peer, "enrollments", 201, { name, capabilities });
    const { userCode, deviceCode, verificationUrl, intervalSeconds } = challenge;
    assert.ok(/^[A-Z2-7]{12}$/.test(userCode) && /^[a-f0-9]{64}$/.test(deviceCode));
    assert.equal(verificationUrl, web + "/runtimes");
    assert.ok(Number.isInteger(intervalSeconds) && intervalSeconds > 0 && intervalSeconds <= 10);
    await client(web, "enrollments/inspect", 401, { userCode });
    let nextPoll = Date.now() + intervalSeconds * 1000;
    async function poll(server, status) {
        await wait(Math.max(0, nextPoll - Date.now()));
        const reply = await client(server, "enrollments/poll", status, { deviceCode });
        nextPoll = Date.now() + intervalSeconds * 1000;
        return reply;
    }
    const approvePath = enrollment + "/" + challenge.id + "/approve";
    const consent = { userCode, workspaceId, private: true, sharedWithUserIds: [] };
    const rejected = async (data, status) => {
        const response = await page.request.post(approvePath, { headers, data });
        checkStatus(approvePath.slice(runtime.length), response.status(), status);
        const body = await response.json();
        assert.ok(!Object.hasOwn(body, "runtimeId") && !Object.hasOwn(body, "deviceToken"));
    };
    await rejected({ ...consent, sharedWithUserIds: [user.accountId] }, 422);
    await client(peer, "enrollments/poll", 422, { deviceCode, userCode });
    await devices(0);

    phase = "open the approval dialog and validate the code";
    await page.goto(verificationUrl);
    const picker = page.getByRole("banner").locator('input[role="combobox"][data-workspace-id]');
    await picker.fill(key);
    await page
        .getByRole("option")
        .and(page.locator(`[data-workspace-id="${workspaceId}"]`))
        .click();
    await expect(picker).toHaveAttribute("data-workspace-id", workspaceId);
    const entry = button(page, /^(?:新增设备审批|New device approval)$/);
    const dialog = page.getByRole("dialog", { name: /^(?:审批设备|Approve a device)$/ });
    const code = dialog.getByRole("textbox", { name: /^(?:设备审批码|Approval code)$/ });
    const inspect = button(dialog, /^(?:检查设备|Inspect device)$/);
    const approve = button(dialog, /^(?:审批设备|Approve device)$/);
    const sharing = dialog.getByRole("combobox", { name: /^(?:共享范围|Sharing)$/ });
    const writes = [];
    page.on("request", (request) => {
        if (request.method() === "POST" && request.url().startsWith(web + enrollment + "/"))
            writes.push(new URL(request.url()).pathname);
    });
    const submit = async (control, path, expected) => {
        const [response] = await Promise.all([
            page.waitForResponse((r) => r.url() === web + path && r.request().method() === "POST"),
            control.press("Enter"),
        ]);
        checkStatus(path.slice(runtime.length), response.status(), 200);
        assert.deepEqual(response.request().postDataJSON(), expected);
        const receipt = await response.json();
        assert.ok(!Object.hasOwn(receipt, "deviceToken") && !Object.hasOwn(receipt, "deviceCode"));
        return receipt;
    };
    const inspectPath = enrollment + "/inspect";
    const preview = async () => {
        await code.fill(userCode.toLowerCase());
        const result = await submit(inspect, inspectPath, { userCode });
        assert.equal(result.id, challenge.id);
        assert.deepEqual(result.capabilities, capabilities);
        await expect(dialog.getByRole("heading", { name, exact: true })).toBeVisible();
        await expect(dialog).toContainText("linux / x64");
        await expect(dialog).toContainText("chromium");
        await expect(sharing).toContainText(/私有|Private/);
    };
    await entry.press("Enter");
    await code.fill("BAD!");
    await inspect.click();
    assert.ok(await code.evaluate((input) => input.validity.patternMismatch));
    await expect(approve).toHaveCount(0);
    assert.equal(writes.length, 0);

    phase = "cancel a shared preview and confirm the client is still pending";
    await preview();
    await sharing.click();
    await page.getByRole("option", { name: /^(?:共享给当前工作区|Share with this Workspace)$/ }).click();
    await button(dialog, /^(?:取消|Cancel)$/).press("Enter");
    await expect(dialog).toBeHidden();
    await expect(entry).toBeFocused();
    assert.deepEqual(writes, [inspectPath]);
    assert.equal((await poll(web, 202)).status, "PENDING");
    await devices(0);

    phase = "approve a new private preview and reject replay";
    await entry.click();
    assert.equal((await code.inputValue()).length, 0);
    await expect(approve).toHaveCount(0);
    await preview();
    const { runtimeId } = await submit(approve, approvePath, consent);
    assert.ok(runtimeId);
    const success = page.getByRole("dialog", { name: /^(?:操作成功|Operation succeeded)$/ });
    await expect(success).toContainText(/设备已批准|Device approved/);
    await button(success, /^(?:确定|OK)$/).click();
    await expect(dialog).toBeHidden();
    assert.deepEqual(writes, [inspectPath, inspectPath, approvePath]);
    await rejected(consent, 404);
    const row = page.getByRole("row").filter({ has: page.getByRole("cell", { name, exact: true }) });
    await expect(row).toContainText(/待处理|Pending/);
    const pending = await devices(1);
    assert.equal(pending.runtimeId, runtimeId);
    assert.equal(pending.enrolled, false);
    assert.equal(pending.ownerId, user.accountId);
    assert.equal(pending.sharedWithWorkspace, false);
    assert.deepEqual(pending.sharedWithUserIds, []);

    phase = "exclude the pending registration and restore it before redemption";
    await button(page, /^(?:筛选|Filter)$/).press("Enter");
    await page.getByRole("menuitem", { name: /^(?:排除设备状态|Exclude device status)$/ }).press("ArrowRight");
    const [excluded] = await Promise.all([
        page.waitForResponse((response) => {
            const url = new URL(response.url());
            return url.pathname === directory && url.searchParams.get("excludeStatus") === "PENDING";
        }),
        page.getByRole("menuitemradio", { name: /^(?:待处理|Pending)$/ }).press("Enter"),
    ]);
    assert.equal(excluded.status(), 200);
    const filtered = await excluded.json();
    assert.equal(filtered.page, 1);
    assert.equal(filtered.total, 0);
    assert.deepEqual(filtered.items, []);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(row).toHaveCount(0);
    await button(page, /^(?:查看全部|All)$/).click();
    await expect(row).toContainText(/待处理|Pending/);

    phase = "redeem once, then read identity and the registered device";
    const { runnerId, deviceToken } = await poll(peer, 200);
    assert.ok(typeof deviceToken === "string" && deviceToken.length > 0);
    let revoked = false;
    try {
        assert.equal(runnerId, runtimeId);
        const identity = { workspaceId, runtimeId, trustStatus: "USER_REGISTERED", status: "OFFLINE" };
        assert.deepEqual(await client(web, "self", 200, undefined, deviceToken), identity);
        await page.reload();
        await expect(row).toContainText(/离线|Offline/);
        await expect(row).toContainText(/用户登记|User registered/);
        await expect(row).toContainText(/私有|Private/);
        assert.equal((await devices(1)).enrolled, true);
        await poll(web, 401);

        phase = "reject malformed logout without revoking the client";
        await client(peer, "logout", 422, { workspaceId }, deviceToken);
        assert.deepEqual(await client(web, "self", 200, undefined, deviceToken), identity);
        phase = "log out, reject the revoked token and reload the directory";
        const receipt = await client(peer, "logout", 200, {}, deviceToken);
        revoked = true;
        assert.deepEqual(receipt, { ...identity, status: "REVOKED" });
        await client(web, "self", 401, undefined, deviceToken);
        await devices(0, false);
        const removed = await devices(1);
        assert.equal(removed.runtimeId, runtimeId);
        assert.equal(removed.revoked, true);
        await page.reload();
        await expect(row).toContainText(/已吊销|Revoked/);
    } finally {
        if (!revoked) await client(peer, "logout", 200, {}, deviceToken);
    }
    await verifyAccess(page, workspaceId, user.accountId);
}

// One dedicated workspace, two HTTP peers, and no local Agent. Keep device proofs and raw replies
// out of diagnostics. Verify the committed device view and domain audit independently of the UI.
async function verifyAccess(page, workspaceId, accountId) {
    const root = "workspaces/" + workspaceId;
    const instance = randomUUID();
    async function request(path, token, method = "GET", data, expected = 200) {
        const response = await fetch(peer + "/api/v1/" + path, {
            method,
            headers: {
                "content-type": "application/json",
                "x-veriq-instance": instance,
                ...(token ? { authorization: "Bearer " + token } : {}),
            },
            body: JSON.stringify(data),
            redirect: "error",
            signal: AbortSignal.timeout(15000),
        });
        assert.equal(response.status, expected);
        return response.json();
    }
    phase = "create distinct editor and viewer accounts";
    const admin = await request("login", null, "POST", { email: "admin@example.test", password });
    assert.equal(admin.accountId, accountId);
    const actor = async (role) => {
        const email = randomUUID() + "@example.test";
        const password = randomUUID();
        const invitation = await request(root + "/identity/invite", admin.token, "POST", { email, role });
        await request("identity/accept-invite", null, "POST", { token: invitation.token, password });
        const login = await request("login", null, "POST", { email, password });
        return { token: login.token, id: login.accountId, email, password };
    };
    const editor = await actor("EDITOR");
    const viewer = await actor("VIEWER");
    const start = (name) =>
        client(peer, "enrollments", 201, {
            name,
            capabilities: { os: "linux", arch: "x64", engineVersion: "0.1.0", browsers: ["chromium"] },
        });
    const name = "Grant changes";
    const challenge = await start(name);
    const approvePath = "runtime/enrollments/" + challenge.id + "/approve";
    const body = { workspaceId, userCode: challenge.userCode, private: false, sharedWithUserIds: [editor.id] };
    phase = "reject self and mixed self without consuming the challenge";
    for (const ids of [[accountId], [viewer.id, accountId]]) {
        const denied = await request(approvePath, admin.token, "POST", { ...body, sharedWithUserIds: ids }, 422);
        assert.equal(denied.runtimeId, undefined);
    }
    await request(approvePath, editor.token, "POST", body, 403);
    const directory = root + "/devices";
    assert.equal((await request(directory, admin.token)).total, 0);
    phase = "search self, switch scope and approve another member";
    await button(page, "New device approval").click();
    const dialog = page.getByRole("dialog", { name: "Approve a device" });
    await dialog.getByLabel("Approval code").fill(challenge.userCode);
    await button(dialog, "Inspect device").click();
    const sharing = dialog.getByRole("combobox", { name: "Sharing" });
    const scope = async (title) => {
        await sharing.click();
        await page.getByRole("option", { name: title }).click();
    };
    await scope("Share with selected members");
    const search = dialog.getByRole("searchbox", { name: "Search workspace members" });
    await search.fill("admin@example.test");
    await expect(dialog.getByRole("checkbox", { name: /admin@example.test/ })).toBeDisabled();
    await search.fill(editor.email);
    const selected = dialog.getByRole("checkbox", { name: new RegExp(editor.email) });
    await selected.check();
    await scope(/Private/);
    await expect(selected).toHaveCount(0);
    await scope("Share with selected members");
    await expect(selected).toBeChecked();
    const [approved] = await Promise.all([
        page.waitForResponse((r) => r.url() === web + "/api/v1/" + approvePath),
        button(dialog, "Approve device").press("Enter"),
    ]);
    assert.equal(approved.status(), 200);
    assert.deepEqual(approved.request().postDataJSON(), body);
    const { runtimeId } = await approved.json();
    const acknowledge = async () => {
        const success = page.getByRole("dialog", { name: "Operation succeeded" });
        await button(success, "OK").press("Enter");
    };
    await acknowledge();
    await request(approvePath, admin.token, "POST", body, 404);
    const device = directory + "/" + runtimeId;
    const read = () => request(device, admin.token);
    const put = (name, data, status = 200, token = admin.token) =>
        request(device + "/" + name, token, "PUT", data, status);
    const audit = async () => {
        const logs = await request(root + "/audit?source=domain&q=device.&size=100", admin.token);
        assert.ok(logs.total <= 100);
        return logs.items
            .filter((item) => item.targetId === runtimeId)
            .map((item) => item.action)
            .sort();
    };
    const before = await read();
    assert.deepEqual(before.sharedWithUserIds, [editor.id]);
    const grants = { workspaceId, userIds: [editor.id, viewer.id], sharedWithWorkspace: false };
    const managed = { trustStatus: "MANAGED" };
    const delivery = { allowCredentialDelivery: true };
    phase = "deny non-owner changes and verify state and audits";
    const created = await audit();
    assert.ok(created.includes("device.approved"));
    await put("grants", grants, 403, editor.token);
    await put("trust", managed, 403, editor.token);
    await put("credential-delivery", delivery, 403, editor.token);
    await request(device + "/revoke", editor.token, "POST", {}, 403);
    assert.deepEqual(await read(), before);
    assert.deepEqual(await audit(), created);
    await wait(challenge.intervalSeconds * 1000);
    const { deviceToken } = await client(web, "enrollments/poll", 200, { deviceCode: challenge.deviceCode });
    phase = "submit browser mode using the live drawer and fenced device revision";
    const presence = (headless, headedAvailable) =>
        request("runtime/presence", deviceToken, "POST", {
            browser: { headless, headedAvailable, health: "READY" },
        });
    try {
        await presence(true, false);
        const browser = () => request(device + "/browser", admin.token);
        const initial = await browser();
        const switchMode = { revision: initial.revision, headless: false };
        const priorAudit = await audit();
        await put("browser", switchMode, 409);
        await put("browser", switchMode, 403, editor.token);
        await put("browser", switchMode, 404, viewer.token);
        for (const invalid of [
            { revision: -1, headless: false },
            { revision: initial.revision, headless: "true" },
            { revision: initial.revision },
            { ...switchMode, deviceId: runtimeId },
        ])
            await put("browser", invalid, 422);
        assert.deepEqual(await browser(), initial);
        assert.deepEqual(await audit(), priorAudit);
        await presence(true, true);
        await page.reload();
        const row = page.getByRole("row").filter({ has: page.getByRole("cell", { name, exact: true }) });
        await button(row, "View device details").click();
        const drawer = page.getByRole("dialog", { name });
        const [changed] = await Promise.all([
            page.waitForResponse(
                (r) => r.url() === web + "/api/v1/" + device + "/browser" && r.request().method() === "PUT",
            ),
            drawer.getByRole("radio", { name: "Windowed" }).click(),
        ]);
        assert.equal(changed.status(), 200);
        assert.deepEqual(changed.request().postDataJSON(), switchMode);
        await acknowledge();
        await expect(drawer.getByRole("radio", { name: "Windowed" })).toBeDisabled();
        await page.keyboard.press("Escape");
        const switching = await browser();
        assert.deepEqual(switching, {
            ...switchMode,
            revision: initial.revision + 1,
            health: "SWITCHING",
            headedAvailable: true,
        });
        await put("browser", switchMode, 409);
        assert.deepEqual(await browser(), switching);
        assert.deepEqual(await audit(), [...priorAudit, "device.browser.update"].sort());
        await presence(false, true);
        assert.equal((await browser()).health, "READY");
        console.log("Device mode PUT: 200, 403, 404, 409, 422; one successful audit; READY after acknowledgement");

        phase = "preserve trust and delivery on unchanged grants, trust and delivery";
        await put("grants", grants);
        await put("trust", managed);
        await put("credential-delivery", delivery);
        const pinned = await read();
        const pinnedAudit = await audit();
        assert.equal(pinned.allowCredentialDelivery, true);
        await put("grants", { ...grants, userIds: [...grants.userIds].reverse() });
        await put("trust", managed);
        await put("credential-delivery", delivery);
        assert.deepEqual(await read(), pinned);
        assert.deepEqual(await audit(), pinnedAudit);
        await page.reload();
        const mutations = [];
        page.on("request", (r) => {
            if (r.method() === "PUT" && r.url().startsWith(web + "/api/v1/" + device + "/")) mutations.push(r.method());
        });
        for (const [title, save] of [
            ["Device sharing", "Save sharing"],
            ["Device trust", "Save trust"],
            ["Workspace credential delivery", "Save credential delivery"],
        ]) {
            await button(row, title).click();
            const settings = page.getByRole("dialog", { name: title });
            const submit = button(settings, save);
            await expect(submit).toBeDisabled();
            if (title === "Device sharing") {
                const box = settings.getByRole("checkbox", { name: new RegExp(editor.email) });
                await box.uncheck();
                await expect(submit).toBeEnabled();
                await box.check();
                await expect(submit).toBeDisabled();
                const [lookup] = await Promise.all([
                    page.waitForResponse((response) => {
                        const url = new URL(response.url());
                        return url.pathname === "/api/v1/" + root + "/members" && url.searchParams.has("userIds");
                    }),
                    settings.getByRole("searchbox", { name: "Search workspace members" }).fill(viewer.email),
                ]);
                assert.equal(lookup.status(), 200);
                assert.equal(new URL(lookup.url()).searchParams.get("userIds"), editor.id);
                const result = await lookup.json();
                assert.deepEqual(
                    result.items.map((item) => item.userId),
                    [editor.id],
                );
                await expect(box).toBeChecked();
                await expect(submit).toBeDisabled();
            }
            await submit.evaluate((node) => node.form.requestSubmit());
            await settings.locator("input:not([disabled])").first().press("Enter");
            await page.keyboard.press("Escape");
            await expect(settings).toHaveCount(0);
        }
        assert.deepEqual(mutations, []);
        assert.deepEqual(await read(), pinned);
        assert.deepEqual(await audit(), pinnedAudit);
        phase = "clear delivery and trust only for real changes";
        await put("trust", { trustStatus: "USER_REGISTERED" });
        assert.equal((await read()).allowCredentialDelivery, false);
        await put("trust", managed);
        await put("credential-delivery", delivery);
        await put("grants", { ...grants, userIds: [editor.id] });
        const reset = await read();
        assert.equal(reset.trustStatus, "USER_REGISTERED");
        assert.equal(reset.allowCredentialDelivery, false);
        assert.equal(reset.revision, pinned.revision + 4);
        console.log(
            "Device approvals: rejected self and mixed self, one legal approval, no-op audit " +
                "unchanged, real changes reset",
        );
    } finally {
        await request(device + "/revoke", admin.token, "POST", {});
    }
    phase = "reject browser writes after device revocation";
    const retired = await audit();
    await request(device + "/browser", admin.token, "GET", undefined, 404);
    await put("browser", { headless: true, revision: 1 }, 404);
    assert.deepEqual(await audit(), retired);

    // Revoke approval between inspection and confirmation. Another session changes only the
    // editor's grants. The code must remain unconsumed until a newly authorized confirmation.
    const policyPath = root + "/role-policy";
    const setEditor = async (...permissions) => {
        const { version, roles } = await request(policyPath, admin.token);
        await request(policyPath, admin.token, "PUT", {
            version,
            roles: { ...roles, EDITOR: ["view", ...permissions] },
        });
    };
    phase = "deny execute-only approval and close an inspected preview on revocation";
    const operator = await page
        .context()
        .browser()
        .newPage({
            baseURL: web,
            locale: "en-US",
            viewport: { width: 1280, height: 800 },
        });
    operator.setDefaultTimeout(15000);
    try {
        await setEditor("execute");
        await operator.goto("/login");
        await operator.getByRole("textbox", { name: "Email" }).fill(editor.email);
        await operator.getByLabel("Password").fill(editor.password);
        await button(operator, "Sign in").click();
        await expect(operator.locator(".vq-account-sessions-table .vq-account-session-current")).toBeVisible({
            timeout: 15000,
        });
        await operator.goto("/runtimes");
        const entry = button(operator, "New device approval");
        const table = operator.getByRole("table", { name: "Registered devices" });
        await expect(table).toBeVisible();
        await expect(entry).toHaveCount(0);
        const candidate = await start("Authority switch");
        const path = "runtime/enrollments/" + candidate.id + "/approve";
        const consent = { workspaceId, userCode: candidate.userCode, private: true, sharedWithUserIds: [] };
        await request(path, editor.token, "POST", consent, 403);
        const approval = operator.getByRole("dialog", { name: "Approve a device" });
        const inspect = async () => {
            await operator.reload();
            await entry.press("Enter");
            await approval.getByLabel("Approval code").fill(candidate.userCode);
            await button(approval, "Inspect device").click();
            await expect(button(approval, "Approve device")).toBeEnabled();
        };
        await setEditor("manage_environment");
        await inspect();
        await setEditor("execute");
        await expect(approval).toHaveCount(0, { timeout: 15000 });
        await expect(entry).toHaveCount(0);
        await request(path, editor.token, "POST", consent, 403);
        assert.equal((await request(directory, admin.token)).total, 0);
        phase = "approve with environment management alone, then change the owner grants";
        await setEditor("manage_environment");
        await inspect();
        const [answer] = await Promise.all([
            operator.waitForResponse((r) => r.url() === web + "/api/v1/" + path),
            button(approval, "Approve device").click(),
        ]);
        assert.equal(answer.status(), 200);
        const { runtimeId: next } = await answer.json();
        await button(operator.getByRole("dialog", { name: "Operation succeeded" }), "OK").click();
        const nextDevice = directory + "/" + next;
        const entryRow = operator.getByRole("row").filter({ hasText: "Authority switch" });
        await expect(button(entryRow, "Revoke device")).toBeVisible();
        await expect(button(entryRow, "Device sharing")).toHaveCount(0);
        const share = { workspaceId, sharedWithWorkspace: true, userIds: [] };
        const exclusive = await request(nextDevice, admin.token);
        await request(nextDevice + "/grants", editor.token, "PUT", share, 403);
        await request(nextDevice + "/trust", editor.token, "PUT", managed, 403);
        await request(nextDevice + "/credential-delivery", editor.token, "PUT", delivery, 403);
        await request(nextDevice + "/grants", admin.token, "PUT", share, 403);
        assert.deepEqual(await request(nextDevice, admin.token), exclusive);
        await setEditor("edit");
        await operator.reload();
        await expect(button(entryRow, "Device sharing")).toBeVisible();
        await expect(button(entryRow, "Revoke device")).toHaveCount(0);
        await request(nextDevice + "/revoke", editor.token, "POST", {}, 403);
        await request(nextDevice + "/grants", editor.token, "PUT", share);
        assert.equal((await request(nextDevice, admin.token)).sharedWithWorkspace, true);
        phase = "revoke another owner's device and deny approvals after archival";
        await page.reload();
        const managedRow = page.getByRole("row").filter({ hasText: "Authority switch" });
        await expect(button(managedRow, "Device sharing")).toHaveCount(0);
        await button(managedRow, "Revoke device").click();
        await button(page.getByRole("dialog", { name: "Revoke device" }), "Revoke device").click();
        await acknowledge();
        await expect(managedRow).toContainText("Revoked");
        const current = await request(root, admin.token);
        await request(root, admin.token, "DELETE", { expectedRevision: current.revision });
        await page.reload();
        await expect(page.getByRole("table", { name: "Registered devices" })).toBeVisible();
        await expect(button(page, "New device approval")).toHaveCount(0);
        const expired = await start("Archived workspace");
        await request(
            "runtime/enrollments/" + expired.id + "/approve",
            admin.token,
            "POST",
            {
                ...consent,
                userCode: expired.userCode,
            },
            403,
        );
        assert.equal((await request(directory, admin.token)).total, 0);
        console.log(
            "Live role changes: execute, environment management, edit-only owner, non-owner revoke and archive passed",
        );
    } finally {
        await operator.close();
    }
}

const browser = await chromium.launch({ chromiumSandbox: process.env.VERIQ_TRUSTED_TESTS !== "1" });
try {
    const page = await browser.newPage({ baseURL: web, locale: "en-US", viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(15000);
    await verify(page);
    console.log("Device authorization passed: cancel, approve, one-time redemption, self, logout and revocation");
} catch (error) {
    // Playwright call logs and assertion diffs can contain the approval code or the device credential.
    const line = error.stack?.match(/rust-device-authorization\.mjs:(\d+):/)?.[1];
    console.error("Device authorization failed during " + phase + " (line " + (line ?? "unknown") + ")");
    process.exitCode = 1;
} finally {
    await browser.close();
}
