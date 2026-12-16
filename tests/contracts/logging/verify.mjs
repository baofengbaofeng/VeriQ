import assert from "node:assert/strict";
import { renderLog } from "../../../packages/contracts/src/log-format.ts";
import expectedRecords from "./expected.json" with { type: "json" };

export function normalize(line) {
    assert.ok(Buffer.byteLength(line) <= 4096);
    assert.doesNotMatch(line, /[\r\n\u001b\u0085\u2028\u2029]|hidden|user@example\.test/);
    const header = line.match(/^(\[[A-Z]+\])\[(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}\+0000)\]\[([^\]]*)\] /);
    assert.ok(header, line);
    assert.ok(Number.isFinite(Date.parse(header[2])));
    if (header[3]) assert.match(header[3], /^[\w.-]+:[1-9]\d*$/);
    return line
        .replace(header[0], `${header[1]} `)
        .replace(/\|\|(traceid|spanid|cspanid|response_spanid)=([^|]*)/g, (_, key, value) => {
            assert.match(value, /^[0-9a-f]+$/);
            assert.doesNotMatch(value, /^0+$/);
            assert.equal(value.length, key === "traceid" ? 32 : 16);
            return (
                "||" +
                key +
                "=" +
                { traceid: "a", spanid: "b", cspanid: "c", response_spanid: "d" }[key].repeat(value.length)
            );
        })
        .replace(/\|\|proc_time=([^|]*)/, (_, seconds) => {
            assert.match(seconds, /^\d+(\.\d+)?(e-\d+)?$/);
            assert.ok(Number(seconds) < 10);
            return "||proc_time=0.25";
        });
}

export function checkConsole(source, lines) {
    assert.equal(lines.length, 6);
    assert.deepEqual(lines.slice(0, 2).map(normalize), expectedRecords[source].slice(0, 2));
    const cases = [
        ["log", "NOTICE", "key=1||second=2\nline\tend"],
        ["info", "NOTICE", ""],
        ["error", "ERROR", "password=hidden user@example.test"],
        ["log", "NOTICE", "字🚀|".repeat(500)],
    ];
    for (const [i, [method, level, message]] of cases.entries()) {
        const line = lines[i + 2];
        const actual = normalize(line);
        const [, stamp, location] = line.match(/^\[\w+\]\[(.*?)\]\[(.*?)\]/);
        const expected = renderLog({
            level,
            timestamp: new Date(stamp),
            location,
            tag: "_undef",
            fields: { source, event: "console." + method, argument_count: 1, _msg: message },
        });
        assert.equal(actual, normalize(expected));
        if (i === 3) assert.ok(Buffer.byteLength(line) > 4080);
    }
}

export function checkControl(line, request, operation) {
    const normalized = normalize(line);
    const id = request.headers["x-trace-id"];
    const child = request.headers["x-cspanid"];
    assert.match(id, /^[a-f0-9]{32}$/);
    assert.match(child, /^[a-f0-9]{16}$/);
    assert.ok(line.includes("||traceid=" + id + "||spanid="));
    assert.ok(line.includes("||cspanid=" + child + "||uri="));
    assert.ok(!line.includes("||spanid=" + child + "||"));
    const expected = expectedRecords.runtime[request.status >= 400 ? 2 : 1]
        .replace("runtime.resource", operation)
        .replace("method=GET", "method=" + request.method)
        .replace("errno=429", "errno=" + request.status);
    assert.equal(normalized, expected);
}
