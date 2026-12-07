import assert from "node:assert/strict";
import test from "node:test";
import {
    ownedTraceOrigin,
    allowedTraceRequest,
    parseTraceViewerPreferences,
} from "../src/main/windows/viewer-policy.ts";

test("native trace only accepts supported language and theme preferences", () => {
    assert.deepEqual(parseTraceViewerPreferences({ language: "zh", theme: "dark" }), { language: "zh", theme: "dark" });
    for (const input of [
        { language: "zh", theme: "system" },
        { language: "de", theme: "light" },
        { language: "en", theme: "light", url: "https://example.invalid" },
    ])
        assert.throws(() => parseTraceViewerPreferences(input), /IPC_PAYLOAD_INVALID/);
});

/**
 * Native Trace pages are the single loopback source of the background private viewer; platform sessions cannot be
 * reused and an arbitrary URL from a listener log cannot be treated as a navigable capability; these positive and
 * negative cases cover host, protocol, credentials, default port and path confusion.
 */
test("native trace accepts only the owned loopback viewer endpoint", () => {
    assert.equal(
        ownedTraceOrigin("http://127.0.0.1:43127/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/trace/index.html?trace=private.zip"),
        "http://127.0.0.1:43127",
    );
    for (const value of [
        "http://127.0.0.1:43127",
        "http://127.0.0.1:43127/trace/index.html",
        "https://127.0.0.1:43127/trace/index.html",
        "http://evil.test:43127/trace/index.html",
        "http://127.0.0.1/trace/index.html",
        "http://user@127.0.0.1:43127/trace/index.html",
        "http://127.0.0.1:43127/other",
    ])
        assert.throws(() => ownedTraceOrigin(value), /TRACE_ORIGIN_DENIED/);
});

/**
 * The official blank-snapshot exception for subframes must not become a main frame or an arbitrary external network
 * channel, and exact origin comparison also excludes other ports on the same host; these assertions directly cover
 * the actual request decision function of Trace Session.
 */
test("trace snapshot exception does not permit main frames or external traffic", () => {
    const origin = "http://127.0.0.1:43127";
    assert.equal(allowedTraceRequest("data:text/html;base64,PGJvZHk+", "subFrame", origin), true);
    assert.equal(allowedTraceRequest("data:text/html;base64,PGJvZHk+", "mainFrame", origin), false);
    assert.equal(allowedTraceRequest("data:font/woff2;base64,d09GMg==", "font", origin), true);
    assert.equal(allowedTraceRequest("data:font/woff2;base64,d09GMg==", "mainFrame", origin), false);
    assert.equal(allowedTraceRequest("http://127.0.0.1:43128/trace/index.html", "mainFrame", origin), false);
    assert.equal(allowedTraceRequest("https://example.com/", "xhr", origin), false);
    assert.equal(allowedTraceRequest(origin + "/private/trace/file?path=trace.zip", "xhr", origin), true);
});
