// Invoked by the Rust integration test. Node 24 runs the shipped TypeScript directly.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { renderLog } from "../../../packages/contracts/src/log-format.ts";

const source = readFileSync(new URL("../../../packages/contracts/fixtures/log-format.json", import.meta.url), "utf8");
assert.equal(
    createHash("sha256").update(source.replaceAll("\r\n", "\n")).digest("hex"),
    "065a6c91dbcd8b93c6d9f8f23398c5ffd671f67e04c6632d47fcb903ddaa44c4",
    "The shared log format changed. Review the protocol fixture and both formatters.",
);
const samples = JSON.parse(source);
const timestamp = "2026-10-15T06:03:27.812Z";
const location = "probe.rs:42";

function add(name, fields, level = "notice", tag = "_undef") {
    samples.push({ name, input: { level, timestamp, location, tag, fields } });
}

for (const [index, level] of ["FATAL", "error", "WARNING", "strace", "INFO", "TRACE", "debug", "critical"].entries()) {
    const tag = [
        "request_in",
        "request_out",
        "http_success",
        "http_failure",
        "mysql_success",
        "mysql_failure",
        "smtp_success",
        "smtp_failure",
    ][index];
    add(level, {}, level, `_com_${tag}`);
}
add("controls", {
    "": "skip",
    _stack: "x\r\n\ny",
    empty: "",
    "a\t\\|=": "\u0000\u001b\b\u007f\u0085\u2028\u2029",
    details: "字🚀\\||\n",
    zero: 0,
    tiny: 1e-7,
    small: 1e-6,
    big: 1e21,
    negative: -3.25,
    ok: false,
});
add("key aliases and inline credentials", {
    "Set-Cookie": "hidden",
    "API.KEY": "hidden",
    privateKey: "hidden",
    db_url: "hidden",
    sessionId: "hidden",
    clientSecretSize: 10,
    credentialBytes: 3,
    phone_count: 0,
    passwordTotal: 6,
    tokenLength: 4,
    _msg: "tel:+86-13800138000,13900139000 ID 11010519491231002X and user@example.test",
    notes: "密码 token='a\\'b' flags=ok access-token: hidden Cookie=hidden postgres+asyncpg://host/db",
});
for (const suffix of ["字🚀|", "|\n", "\u001b", "\t"]) {
    add(`byte boundary ${JSON.stringify(suffix)}`, { event: "test", details: suffix.repeat(3000), tail: "unused" });
}
add("oversized first key", { ["🚀".repeat(1024)]: "value", tail: "unused" });
add("oversized last key", { event: "test", ["\\".repeat(2048)]: "value", tail: "unused" });

const lines = samples.map(({ name, input, expected }) => {
    const line = renderLog({ ...input, timestamp: new Date(input.timestamp) });
    if (expected !== undefined) assert.equal(line, expected, name);
    assert.ok(Buffer.byteLength(line) <= 4096);
    assert.doesNotMatch(line, /[\n\r\u0085\u2028\u2029]/);
    assert.ok(!line.includes("\u001b"));
    // Preserve the order even if the Rust workspace chooses a sorted JSON object implementation.
    return { name, ...input, fields: Object.entries(input.fields ?? {}), line };
});
process.stdout.write(JSON.stringify(lines));
