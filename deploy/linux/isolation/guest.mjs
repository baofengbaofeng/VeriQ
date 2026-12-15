// Entrypoint for one isolated execution. No host directory or daemon socket
// is mounted. Child output is kept away from the control stream on stdout.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, open, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { finished } from "node:stream/promises";
const names = ["screenshot.png", "trace.zip", "video.webm", "downloads.tar"];
const max = 1 << 20;
const reader = (stream) => {
    const chunks = stream[Symbol.asyncIterator]();
    let pending = Buffer.alloc(0);
    return async (n) => {
        const bytes = Buffer.alloc(n);
        let offset = 0;
        while (offset < n) {
            if (!pending.length) {
                const { value, done } = await chunks.next();
                if (done) throw Error("unexpected EOF");
                pending = value;
            }
            const copied = pending.copy(bytes, offset);
            offset += copied;
            pending = pending.subarray(copied);
        }
        return bytes;
    };
};
async function put(out, data) {
    if (!out.write(data)) await once(out, "drain");
}
async function evidence(name) {
    const index = names.indexOf(name);
    if (index === -1) throw Error("artifact kind");
    const file = await open("evidence/" + name, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size < 1 || stat.size > 128 * 1024 * 1024) throw Error("artifact length");
        const header = Buffer.alloc(9);
        header[4] = index;
        header.writeUInt32BE(stat.size, 5);
        await put(process.stdout, header);
        for await (const chunk of file.createReadStream({ end: stat.size - 1, autoClose: false }))
            await put(process.stdout, chunk);
    } finally {
        await file.close();
    }
}
async function frame(read, allowEmpty = false) {
    const len = (await read(4)).readUInt32BE();
    if (len > max || (!allowEmpty && !len)) throw Error("frame");
    return read(len);
}
async function forward(read, sink, events) {
    for (;;) {
        const body = await frame(read);
        if (events) {
            const { event } = JSON.parse(body);
            if (event.type === "ARTIFACT") await evidence(event.name);
        }
        const header = Buffer.alloc(4);
        header.writeUInt32BE(body.length);
        await put(sink, Buffer.concat([header, body]));
    }
}
for (const dir of ["workspace", "evidence", "tmp", "downloads"]) await mkdir(dir, { mode: 0o700 });
const read = reader(process.stdin);
const script = await frame(read, true);
if (script.length) await writeFile("workspace/test.mjs", script, { mode: 0o400, flag: "wx" });
const worker = spawn(
    process.execPath,
    ["--max-old-space-size=384", new URL("./engines/packages/runner-worker/src/main.ts", import.meta.url).pathname],
    {
        stdio: ["ignore", 2, 2, "pipe"],
    },
);
try {
    await Promise.race([
        forward(read, worker.stdio[3], false),
        forward(reader(worker.stdio[3]), process.stdout, true),
        finished(worker.stdio[3]),
    ]);
} catch {
    process.exitCode = 1;
} finally {
    worker.kill("SIGKILL");
    process.exit(process.exitCode ?? 0);
}
