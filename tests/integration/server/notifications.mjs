// Real cross-API invitation, acknowledgement, bounded bulk update and stream revalidation.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
const { VERIQ_A: a, VERIQ_B: b, VERIQ_ADMIN_PASSWORD: password } = process.env;
for (const base of [a, b]) assert.equal(new URL(base).hostname, "127.0.0.1");
const request = async (base, path, token, body, status = 200) => {
    const response = await fetch(base + "/api/v1/" + path, {
        method: body ? "POST" : "GET",
        headers: { ...(token ? { authorization: "Bearer " + token } : {}), "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
    });
    assert.equal(response.status, status, path + " status " + response.status);
    return response.json();
};
const credentials = { email: randomUUID() + "@example.test", password: randomUUID() };
const admin = await request(a, "login", null, { email: "admin@example.test", password });
const invite = async (id) =>
    request(a, "workspaces/" + id + "/identity/invite", admin.token, { email: credentials.email, role: "VIEWER" });
const grant = await invite(admin.workspaces[0].workspaceId);
await request(a, "identity/accept-invite", null, { token: grant.token, password: credentials.password });
const { token } = await request(a, "login", null, credentials);
const path = "notifications";
const head = () => request(b, path + "?page=1&size=25&unread=true&deliveryOrder=true", token);
const before = await head();
const watch = async (key) => {
    const response = await fetch(a + "/api/v1/notifications/stream", {
        method: "POST",
        headers: { authorization: "Bearer " + key, "content-type": "application/json" },
        body: "{}",
        signal: AbortSignal.timeout(30000),
    });
    assert.equal(response.status, 200);
    return revisions(response);
};
async function* revisions(watch) {
    let data = "";
    for await (const chunk of watch.body.pipeThrough(new TextDecoderStream())) {
        data += chunk;
        while (data.includes("\n\n")) {
            const i = data.indexOf("\n\n");
            const frame = data.slice(0, i);
            data = data.slice(i + 2);
            if (!/^event: *inbox$/m.test(frame)) continue;
            const notice = JSON.parse(/^data: *(.*)$/m.exec(frame)[1]);
            assert.deepEqual(Object.keys(notice), ["revision"]);
            yield notice.revision;
        }
    }
}
const other = await request(b, "login", null, credentials);
const stream = await watch(token);
const parallel = await watch(other.token);
const first = (await stream.next()).value;
assert.equal(first, before.deliveryRevision);
assert.equal((await parallel.next()).value, first);
const add = async (name) => {
    const workspace = await request(b, "workspaces", admin.token, { name, requestId: randomUUID() });
    const invitation = await invite(workspace.workspaceId);
    return { invitation, workspace };
};
const { invitation, workspace } = await add("Alerts " + randomUUID());
const next = (await stream.next()).value;
assert.notEqual(next, first);
assert.equal((await parallel.next()).value, next);
await request(b, "logout", other.token, {});
assert.equal((await parallel.next()).done, true);
await request(a, path, other.token, undefined, 401);
const active = await head();
assert.equal(active.deliveryRevision, next);
assert.ok(BigInt(active.deliveryThrough) > BigInt(before.deliveryThrough));
const notice = active.items.find((row) => row.invitationId === invitation.id);
assert.equal(notice.invitationStatus, "PENDING");
assert.equal(notice.workspaceId, workspace.workspaceId);
assert.equal(notice.readAt, null);
assert.ok(!JSON.stringify(notice).includes(invitation.token));
const endpoint = path + "/" + notice.id;
await request(b, endpoint, admin.token, undefined, 404);
await request(b, endpoint + "/read", admin.token, {}, 404);
await request(a, endpoint + "/accept", admin.token, {}, 404);
const filtered = await request(
    b,
    path + "?kinds=WORKSPACE_INVITED&size=1&q=" + encodeURIComponent(workspace.name),
    token,
);
assert.equal(filtered.total, 1);
assert.equal(filtered.items[0].id, notice.id);
const beyond = await request(a, path + "?page=100&size=1&deliveryOrder=true", token);
assert.deepEqual(beyond.items, []);
for (const field of ["total", "unreadCount", "deliveryRevision", "deliveryThrough", "readThrough"]) {
    assert.equal(beyond[field], active[field]);
}
const excluded = await request(b, path + "?kinds=AGENT_REPLY&deliveryOrder=true", token);
assert.equal(excluded.total, 0);
assert.equal(excluded.unreadCount, active.unreadCount);
assert.equal(excluded.deliveryRevision, active.deliveryRevision);
const later = await add("Next " + randomUUID());
assert.ok((await request(a, path + "/read-all", token, { through: active.readThrough })).updated > 0);
assert.equal((await request(b, path + "/read-all", token, { through: active.readThrough })).updated, 0);
const unread = await head();
assert.equal(unread.items.length, 1);
assert.equal(unread.items[0].invitationId, later.invitation.id);
const read = await request(a, path + "/" + unread.items[0].id + "/read", token, {});
assert.ok(read.readAt);
assert.equal((await head()).unreadCount, 0);
await request(a, "workspaces/" + workspace.workspaceId, token, undefined, 403);
assert.equal((await request(b, endpoint + "/accept", token, {})).workspaceId, workspace.workspaceId);
assert.equal((await request(a, endpoint, token)).invitationStatus, "ACCEPTED");
await request(a, "workspaces/" + workspace.workspaceId, token);
await request(a, "identity/accept-invite", null, { token: invitation.token, password: credentials.password }, 403);
for (const suffix of ["?size=0", "?sort=email:desc", "?unread=1", "?kinds=UNKNOWN", "?owner=" + admin.accountId])
    await request(b, path + suffix, token, undefined, 422);
await request(a, path + "/read-all", token, { through: "invalid" }, 422);
await request(b, path + "/read-all", admin.token, { through: active.readThrough }, 404);
await request(b, path + "?deliveryOrder=true&sort=read:asc", token, undefined, 422);
await invite(later.workspace.workspaceId);
const replaced = path + "/" + unread.items[0].id;
assert.equal((await request(b, replaced, token)).invitationStatus, "REVOKED");
await request(a, replaced + "/accept", token, {}, 403);
await request(b, "workspaces/" + later.workspace.workspaceId, token, undefined, 403);
await request(b, "logout", token, {});
for await (const revision of stream) assert.ok(typeof revision === "string");
await request(a, path, token, undefined, 401);
console.log(
    "PASS cross-process inbox invalidation, scoped invitations, read watermark, detail, acceptance and revocation",
);
