// Raw fixture writes stay on the same loopback disposable writer as the child processes.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";

const database = new URL(process.env.VERIQ_DATABASE_URL);
assert.match(database.pathname, /^\/veriq_[a-z0-9_]*test$/);
assert.equal(database.hostname, "127.0.0.1");
assert(process.env.MYSQL_DEFAULTS && process.argv[2]);

export const mysql = (input) =>
    execFileSync(
        "mysql",
        [
            "--defaults-extra-file=" + process.env.MYSQL_DEFAULTS,
            "--protocol=TCP",
            "--host=127.0.0.1",
            "--port=" + (database.port || 3306),
            "-NB",
            database.pathname.slice(1),
        ],
        { input, encoding: "utf8" },
    ).trim();

export function startWorker(options) {
    const env = { ...process.env, VERIQ_DELIVERY_TARGETS: "[]", ...options };
    delete env.VERIQ_ADMIN_PASSWORD;
    delete env.MYSQL_DEFAULTS;
    const worker = spawn(process.argv[2], [], { env, stdio: ["ignore", "ignore", "inherit"] });
    return { worker, exited: once(worker, "close") };
}
