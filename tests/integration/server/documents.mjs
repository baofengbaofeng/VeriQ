import { excel } from "../assets/documents.mjs";
import { strict as assert } from "node:assert";
import { randomUUID, createHash } from "node:crypto";
const [a, b] = [process.env.VERIQ_A, process.env.VERIQ_B];
assert(a && b && a !== b);
const instance = randomUUID();
const call = async (base, path, token, body, status = 200, headers = {}) => {
    const r = await fetch(base + "/api/v1/" + path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
            "x-veriq-instance": instance,
            ...(token ? { authorization: "Bearer " + token } : {}),
            "content-type": "application/json",
            ...headers,
        },
        body: JSON.stringify(body),
    });
    const raw = await r.text();
    assert.equal(r.status, status, path + " " + r.status + " " + (r.ok ? "" : raw.slice(0, 200)));
    return raw ? JSON.parse(raw) : null;
};
const session = await call(a, "login", null, {
    email: "admin@example.test",
    password: process.env.VERIQ_ADMIN_PASSWORD,
});
const { token } = session,
    ws = (await call(a, "workspaces", token, { requestId: randomUUID(), name: "Documents " + randomUUID() }))
        .workspaceId,
    root = "workspaces/" + ws + "/";
const route = root + "requirement-documents";
const upload = (name, source) => ({
    name,
    mediaType: "text/markdown",
    dataBase64: Buffer.from(source).toString("base64"),
});
const content = "# Scope\n\nOrders require approval\n";
const input = {
    requestId: randomUUID(),
    key: "SPEC_" + randomUUID().toUpperCase(),
    title: "Approval",
    file: upload("rules.md", content),
};
const list = async (query = "") => call(a, route + "?q=" + input.key + query, token);
assert.equal((await list()).total, 0);
for (const data of [
    { key: " " },
    { key: "lowercase" },
    { title: "" },
    { requestId: "bad" },
    { extra: true },
    { files: null },
    { files: [input.file] },
    { file: { ...input.file, mediaType: "text/plain" } },
    { file: { ...input.file, name: "../rules.md" } },
])
    await call(b, route, token, { ...input, ...data }, 422);
assert.equal((await list()).total, 0);
const uploadId = randomUUID();
const put = await fetch(a + "/api/v1/" + root + "attachment-uploads/" + uploadId, {
    method: "PUT",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({
        purpose: "REQUIREMENT",
        sizeBytes: Buffer.byteLength(content),
        offset: 0,
        dataBase64: input.file.dataBase64,
    }),
});
assert.equal(put.status, 200);
const reference = {
    name: input.file.name,
    mediaType: input.file.mediaType,
    uploadId,
    sha256: createHash("sha256").update(content).digest("hex"),
};
const staged = { ...input, file: reference };
await call(b, route, token, { ...input, file: { ...reference, sha256: "f".repeat(64) } }, 409);
assert.equal((await list()).total, 0);
const [doc, replay] = await Promise.all([
    call(a, route, token, staged),
    call(b, route, token, { ...input, file: undefined, files: [reference] }),
]);
assert.deepEqual(doc, replay);
const path = route + "/" + doc.documentId;
assert.equal(doc.revision, 1);
assert.equal(doc.parseStatus, "PARSED");
assert.equal(doc.editRevision, 0);
assert.equal(doc.source.lines[1].line, 3);
assert.equal(doc.source.lines[1].text, "Orders require approval");
assert.equal(doc.sha256, createHash("sha256").update(content).digest("hex"));
assert.equal((await list("&parseStatuses=PARSED&submitterIds=" + doc.importedBy.id + "&sort=revision:desc")).total, 1);
assert.equal((await list("&parseStatuses=PENDING,FAILED")).total, 0);
assert.equal((await list("&submitterIds=" + randomUUID())).total, 0);
for (const q of ["&parseStatuses=bad", "&sort=revision:asc,revision:desc", "&size=0", "&extra=true"])
    await call(a, route + "?q=x" + q, token, undefined, 422);
await call(b, route, token, { ...input, title: "changed" }, 409);
const other = (await call(a, "workspaces", token, { requestId: randomUUID(), name: "scope" + randomUUID() }))
    .workspaceId;
await call(a, path.replace(ws, other), token, undefined, 404);
await call(a, route.replace(ws, other), token, staged, 404);
const original = path + "/original?attachmentId=" + doc.originals[0].attachmentId;
const blob = await fetch(b + "/api/v1/" + original, { headers: { authorization: "Bearer " + token } });
assert.equal(blob.status, 200);
assert.equal(blob.headers.get("content-digest"), `sha-256=:${createHash("sha256").update(content).digest("base64")}:`);
assert.equal(await blob.text(), content);
await call(a, original.replace(ws, other), token, undefined, 404);
const patch = (host, body) =>
    fetch(host + "/api/v1/" + path, {
        method: "PATCH",
        headers: { "content-type": "application/json", authorization: "Bearer " + token },
        body: JSON.stringify(body),
    });
assert.equal((await patch(a, { markdown: " ", expectedRevision: 0 })).status, 422);
const edits = await Promise.all([a, b].map((host) => patch(host, { markdown: "Reviewed", expectedRevision: 0 })));
assert.deepEqual(edits.map((r) => r.status).sort(), [200, 409]);
const edited = await call(b, path, token);
assert.equal(edited.markdown, "Reviewed");
assert.equal(edited.editRevision, 1);
assert.equal(edited.automaticMarkdown, doc.automaticMarkdown);
assert.equal(edited.sha256, doc.sha256);
const v2 = await call(b, route, token, {
    ...input,
    requestId: randomUUID(),
    file: upload("rules.md", "# Scope\n\nApproval changed\n"),
});
assert.equal(v2.revision, 2);
assert.equal((await call(b, path, token)).markdown, "Reviewed");
assert.equal((await list("&size=1&sort=revision:asc")).items[0].revision, 1);
assert.equal((await list("&size=1&page=2&sort=revision:asc")).items[0].revision, 2);
assert.equal((await call(a, path + "/case-links", token)).total, 0);
assert.equal((await call(b, route, token, input)).documentId, doc.documentId);
assert.equal((await list()).total, 2);
console.log(
    "PASS scoped requirement revisions, original download, concurrent import, correction and immutable anchors",
);
const publish = async (source, title = "case") => {
    const { compilationId } = await call(a, root + "publications", token, { title, source }, 202);
    for (let i = 0; i < 600; i++) {
        const found = await call(b, root + "compilations/" + compilationId, token);
        if (["FAILED", "PUBLISHED"].includes(found.state)) return found;
        await new Promise((r) => setTimeout(r, 200));
    }
    throw Error("compiler timeout");
};
const title = "order-" + randomUUID();
const pub = await publish("export default async function test() {}", title);
assert.equal(pub.state, "PUBLISHED");
const options = root + "resource-version-options";
const pick = await call(a, options + "?kind=CASE&q=" + title, token);
assert.equal(pick.total, 1);
assert.equal(pick.items[0].id, pub.publicationId);
assert.deepEqual(await call(b, options + "/" + pub.publicationId, token), pick.items[0]);
const links = path + "/case-links",
    changed = route + "/" + v2.documentId + "/case-links";
const pin = { caseVersionId: pub.publicationId, location: { line: 3 } };
await call(b, links, token, { ...pin, location: { line: 2 } }, 422);
await call(b, links, token, { ...pin, location: { line: 3, extra: true } }, 422);
await call(b, links, token, { ...pin, caseVersionId: randomUUID() }, 404);
const direct = await call(a, links, token, pin);
assert.equal(direct.status, "LINKED");
assert.deepEqual(await call(b, links, token, pin), direct);
assert.equal((await call(a, path, token)).linkedCaseCount, 1);
assert.deepEqual((await call(b, changed + "?q=" + title, token)).items, [{ ...direct, status: "RETEST" }]);
const restored = await call(b, route, token, { ...input, requestId: randomUUID() });
assert.equal((await call(a, route + "/" + restored.documentId + "/case-links", token)).items[0].status, "UNCHANGED");
const erase = async (url, status) => {
    const reply = await fetch(b + "/api/v1/" + url + "/" + direct.id, {
        headers: { authorization: "Bearer " + token },
        method: "DELETE",
    });
    assert.equal(reply.status, status);
};
await erase(changed, 404);
await erase(links, 200);
await erase(links, 404);
assert.equal((await call(a, changed, token)).total, 0);
console.log("PASS published case selector, line binding, inherited impact, invalid positions and scoped unlink");

const email = randomUUID() + "@example.test",
    password = randomUUID();
const invite = await call(a, root + "identity/invite", token, { email, role: "VIEWER" });
await call(b, "identity/accept-invite", null, { token: invite.token, password });
const viewer = (await call(a, "login", null, { email, password })).token;
const info = await call(a, path, viewer);
assert.equal(info.originalAvailable, false);
assert.equal(info.originals, undefined);
await call(b, original, viewer, undefined, 403);
await call(a, route, viewer, input, 403);
await call(a, links, viewer, pin, 403);
assert.equal((await call(b, links, token)).total, 0);
const sheet = { ...excel, mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" };
const spreadsheet = await call(a, route, token, {
    ...input,
    key: "SHEET_" + randomUUID().toUpperCase(),
    file: sheet,
    requestId: randomUUID(),
});
assert.equal(spreadsheet.sourceFormat, "XLSX");
assert.equal(spreadsheet.source.worksheets[0].rows[1].C4, "42");
const cellPin = { caseVersionId: pub.publicationId, location: { sheet: "sheet1.xml", cell: "C4" } };
assert.deepEqual(
    (await call(b, route + "/" + spreadsheet.documentId + "/case-links", token, cellPin)).location,
    cellPin.location,
);
const mixed = await call(a, route, token, {
    requestId: randomUUID(),
    key: "MIX_" + randomUUID().toUpperCase(),
    title: "Combined",
    files: [input.file, sheet],
});
assert.equal(mixed.originals.length, 2);
assert.equal(mixed.source.lines.length, 5);
assert.match(mixed.source.lines[3].text, /C4.*42/);
console.log("PASS read-only role denies original and changes, multi-file positions and spreadsheet coverage");
