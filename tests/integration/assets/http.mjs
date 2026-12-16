// Exercise the production HTTP entry point against an isolated bootstrapped test workspace.
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { checkDocuments } from "./documents.mjs";

const { VERIQ_A, VERIQ_ADMIN_PASSWORD } = process.env;
assert(VERIQ_A && VERIQ_ADMIN_PASSWORD);
async function post(path, token, body, expected = 200) {
    const response = await fetch(new URL("/api/v1/" + path, VERIQ_A), {
        method: "POST",
        headers: {
            "content-type": "application/json",
            "x-request-id": randomUUID(),
            ...(token ? { authorization: "Bearer " + token } : {}),
        },
        body: JSON.stringify(body),
    });
    assert.equal(response.status, expected, path + " returned " + response.status);
    return response.json();
}
const session = await post("login", null, { email: "admin@example.test", password: VERIQ_ADMIN_PASSWORD });
const workspace = session.workspaces[0].workspaceId;
const prefix = "workspaces/" + workspace + "/assets/";
const asset = (action, body, expected) => post(prefix + action, session.token, body, expected);
const key = "DOC_" + randomUUID().toUpperCase();
const file = { name: "spec.md", dataBase64: Buffer.from("# Checkout\n\nSubmit").toString("base64") };
const request = { key, title: key, expectedRevision: 0, files: [file] };
try {
    await post(prefix + "import-requirement", null, request, 401);
    await post("workspaces/" + randomUUID() + "/assets/import-requirement", session.token, request, 403);
    await asset("import-requirement", { ...request, anchors: { forged: "location" } }, 400);
    await asset("import-requirement", { ...request, files: [file, { name: "x.xlsx", dataBase64: "x" }] }, 400);
    await asset("save-version", { ...request, kind: "REQUIREMENT", body: {} }, 400);
    await asset("get-precheck", { rows: [{ key: "row", accessToken: "sensitive" }] }, 400);
    await asset("open-defect", { title: key, manualId: randomUUID(), attemptId: randomUUID() }, 400);
    assert.deepEqual((await asset("list-versions", { q: key })).items, []);

    const first = await asset("import-requirement", request);
    await asset("import-requirement", request, 409);
    const old = await asset("get-version", { id: first.id });
    assert.equal(old.body.anchors["spec.md#line:3"], "Submit");
    assert.equal((await asset("list-versions", { q: key })).items.length, 1);
    await asset("get-source", { id: first.sources[0].id, parentId: randomUUID() }, 404);
    assert.deepEqual(await asset("get-source", { id: first.sources[0].id, parentId: first.id }), file);
    assert.deepEqual((await asset("get-trace", { id: first.id })).items, []);
    console.log("PASS authenticated asset validation, import atomicity, isolation and stale revision checks");

    await checkDocuments(asset);

    const adminPath = "workspaces/" + workspace + "/identity/";
    const admin = (action, body, expected) => post(adminPath + action, session.token, body, expected);
    const email = key + "@example.test";
    const password = randomUUID();
    await admin("invite", { email, role: "UNKNOWN" }, 422);
    const invite = await admin("invite", { email, role: "VIEWER" });
    const proof = { token: invite.token, password };
    const { accountId } = await post("identity/accept-invite", null, proof);
    await post("identity/accept-invite", null, proof, 403);
    const viewer = await post("login", null, { email, password });
    await post(adminPath + "invite", viewer.token, { email, role: "ADMIN" }, 403);
    await post(prefix + "import-requirement", viewer.token, request, 403);
    await post(prefix + "check-evidence", viewer.token, { source: "orders" }, 403);
    await post(prefix + "capture-evidence", viewer.token, {}, 403);
    const edit = { accountId, expectedRevision: 1, role: "EDITOR" };
    await admin("update-member", edit);
    await admin("update-member", edit, 409);
    const target = { accountId, expectedRevision: 2 };
    const reset = await admin("issue-reset", target);
    const next = randomUUID();
    await post("identity/reset-password", null, { token: reset.token, password: next });
    await post(prefix + "list-versions", viewer.token, {}, 401);
    await post("login", null, { email, password }, 401);
    const editor = await post("login", null, { email, password: next });
    const path = "workspaces/" + workspace + "/devices";
    const call = async (route, actor, status = 200, method = "GET", body) => {
        const res = await fetch(new URL("/api/v1/" + route, VERIQ_A), {
            method,
            headers: { authorization: "Bearer " + actor.token, "content-type": "application/json" },
            body: JSON.stringify(body),
        });
        assert.equal(res.status, status, route + " returned " + res.status);
        return res.json();
    };
    assert.equal(session.systemAdmin, true);
    assert.equal(editor.systemAdmin, false);
    await call("account/profile", editor, 422, "PATCH", { displayName: key, systemAdmin: true });
    const me = await call("account/profile", editor, 200, "PATCH", { displayName: " QA employee " });
    assert.equal(me.displayName, "QA employee");
    assert.equal(me.systemAdmin, false);
    const members = await call(
        "workspaces/" + workspace + "/members?active=true&userDisabled=false&userId=" + accountId,
        session,
    );
    assert.equal(members.total, 1);
    assert.equal(members.items[0].displayName, "QA employee");
    const grant = await post(path, session.token, { name: key });
    const device = path + "/" + grant.runtimeId;
    const privateDevice = await call(device, session);
    assert.equal(privateDevice.ownerId, session.accountId);
    assert.equal(privateDevice.sharedWithWorkspace, false);
    assert.equal(privateDevice.canManage, true);
    assert.equal(privateDevice.lastSeenAt, null);
    assert.equal((await call(path + "?q=" + key, editor)).total, 0);
    await call(device, editor, 404);
    const write = (operation, body, status = 200, actor = session) =>
        call(device + "/" + operation, actor, status, "PUT", body);
    const grants = { workspaceId: workspace, userIds: [accountId], sharedWithWorkspace: false };
    await write("grants", { ...grants, workspaceId: randomUUID() }, 403);
    await write("grants", { ...grants, userIds: [randomUUID()] }, 422);
    await write("grants", grants, 403, editor);
    await write("grants", grants);
    assert.equal((await call(path + "?q=" + key, editor)).total, 1);
    assert.equal((await call(device, editor)).canManage, false);
    await write("trust", { trustStatus: "MANAGED" }, 403, editor);
    await write("credential-delivery", { allowCredentialDelivery: true }, 409);
    await write("trust", { trustStatus: "MANAGED" });
    assert.equal((await write("credential-delivery", { allowCredentialDelivery: true })).allowCredentialDelivery, true);
    const resetAccess = await write("grants", { ...grants, userIds: [] });
    assert.equal(resetAccess.allowCredentialDelivery, false);
    assert.equal(resetAccess.trustStatus, "USER_REGISTERED");
    await call(device, editor, 404);
    await post(device + "/revoke", session.token, {});
    await call(device, session, 404);
    console.log("PASS profile isolation, private device filtering, membership grants, trust and delivery reset");
    await admin("remove-member", target);
    await post(prefix + "list-versions", editor.token, {}, 403);
    await post("logout", editor.token, {});
    const ci = await admin("create-service", { name: key, scopes: ["poll"], expiresInHours: 1 });
    assert(ci.token.startsWith("vq_ci_"));
    await post("workspaces/" + workspace + "/runs", ci.token, {}, 403);
    await admin("revoke-service", { id: ci.id });
    assert.equal((await admin("list-services", { q: key })).total, 0);
    console.log("PASS single-use invitations, reset, stale membership, session invalidation and scoped CI");
} finally {
    await post("logout", session.token, {});
}
