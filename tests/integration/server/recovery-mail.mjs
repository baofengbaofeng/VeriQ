// Dedicated loopback SMTP fixture. Do not print the reset URL or message body.
import assert from "node:assert/strict";
import { isolatedApi } from "../distributed/isolated-api.mjs";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
const base = process.env.VERIQ_A;
assert.equal(new URL(base).hostname, "127.0.0.1");
const email = randomUUID() + "@example.test";
const messages = [];
const connections = new Set();
const server = createServer((socket) => {
    connections.add(socket);
    socket.on("close", () => connections.delete(socket));
    socket.setEncoding("utf8");
    socket.write("220 local\r\n");
    let buffer = "",
        data = false,
        content = "";
    socket.on("data", (part) => {
        buffer += part;
        while (buffer.includes("\r\n")) {
            const i = buffer.indexOf("\r\n");
            const line = buffer.slice(0, i);
            buffer = buffer.slice(i + 2);
            if (data) {
                if (line === ".") {
                    messages.push(content);
                    data = false;
                    socket.write("250 accepted\r\n");
                } else content += line + "\n";
            } else if (line === "DATA") {
                data = true;
                socket.write("354 ready\r\n");
            } else if (line.startsWith("RCPT TO:") && line !== "RCPT TO:<" + email + ">") socket.end("550 denied\r\n");
            else socket.write("250 ok\r\n");
        }
    });
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const worker = spawn(process.argv[2], [], {
    env: {
        ...process.env,
        VERIQ_RECOVERY_SMTP: JSON.stringify({
            host: "127.0.0.1",
            port: server.address().port,
            from: "support@example.test",
        }),
    },
    stdio: ["ignore", "pipe", "pipe"],
});
const done = once(worker, "exit");
let output = "";
for (const stream of [worker.stdout, worker.stderr])
    stream.on("data", (data) => {
        output += data;
    });
async function post(path, body, auth, status = 200) {
    const response = await fetch(base + "/api/v1/" + path, {
        method: "POST",
        headers: { "content-type": "application/json", ...(auth && { authorization: "Bearer " + auth }) },
        body: JSON.stringify(body),
    });
    assert.equal(response.status, status, path + " status " + response.status);
    return response.json();
}
try {
    const { token, workspaces } = await post("login", {
        email: "admin@example.test",
        password: process.env.VERIQ_ADMIN_PASSWORD,
    });
    const password = randomUUID();
    await post("admin/users", { email, displayName: "Mail fixture", systemAdmin: false, password }, token, 201);
    const path = "auth/password-reset";
    await post(path, { email: "invalid" }, null, 422);
    await post(path, { email, extra: true }, null, 422);
    for (const value of [randomUUID() + "@example.test", email, email])
        assert.deepEqual(await post(path, { email: value }), {});
    for (let i = 0; i < 150 && !messages.length; i++) await sleep(100);
    assert.equal(messages.length, 1);
    const secret = /\/reset\/confirm#token=([a-f0-9]{64})\b/.exec(messages[0])?.[1];
    assert.ok(secret && messages[0].includes(base + "/reset/confirm#token="));
    const change = { token: secret, newPassword: randomUUID() };
    const results = await Promise.all(
        [200, 403].map(
            async () =>
                (
                    await fetch(base + "/api/v1/" + path + "/confirm", {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify(change),
                    })
                ).status,
        ),
    );
    assert.deepEqual(results.sort(), [200, 403]);
    await post("login", { email, password }, null, 401);
    await post("login", { email, password: change.newPassword });
    assert.equal(messages.length, 1);
    assert.ok(!output.includes(secret));
    process.env.VERIQ_INVITATION_SMTP = JSON.stringify({
        host: "127.0.0.1",
        port: server.address().port,
        from: "support@example.test",
    });
    const invitationPath = "workspaces/" + workspaces[0].workspaceId + "/invitations";
    let invitationUrl;
    await isolatedApi(
        async ({ api }) => {
            const issued = await fetch(api + "/api/v1/" + invitationPath, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: "Bearer " + token },
                body: JSON.stringify({ email, role: "VIEWER", sendEmail: true }),
            });
            assert.equal(issued.status, 201);
            const invite = await issued.json();
            assert.equal(invite.delivery, "SENT");
            invitationUrl = invite.invitationUrl;
            assert.ok(invitationUrl.startsWith(api + "/invitations/accept#token=vq_link_"));
        },
        (s) => {
            output += s;
        },
    );
    assert.equal(messages.length, 2);
    assert.ok(messages[1].includes(invitationUrl));
    assert.ok(!output.includes(invitationUrl.split("#token=")[1]));
    console.log("PASS private workspace invitation mail, operator relay and redaction");
    console.log(
        "PASS loopback recovery mail, uniform request, throttling, single concurrent consumption and redaction",
    );
} finally {
    worker.kill("SIGTERM");
    await done;
    for (const socket of connections) socket.destroy();
    server.close();
}
