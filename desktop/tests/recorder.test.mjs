import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { start } from "../recorder/browser.mjs";

test("separate Chromium masks all fills and generates a replayable draft", async () => {
    const server = createServer((req, res) => {
        if (req.url === "/redirect") {
            res.writeHead(302, { Location: "https://example.invalid/" });
            res.end();
            return;
        }
        res.setHeader("Content-Type", "text/html");
        res.end(
            '<input type="password"><button onclick="this.textContent=document.querySelector(\'input\').value">Set</button>',
        );
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = "http://127.0.0.1:" + server.address().port;
    let recorder;
    try {
        recorder = await start(origin, true, true);
        await assert.rejects(recorder.navigate("//elsewhere.example"));
        await assert.rejects(recorder.navigate("/?token=do-not-record"));
        await assert.rejects(recorder.navigate("/redirect"));
        await recorder.navigate("/");
        assert.deepEqual(recorder.mode("record"), { path: "/" });
        await recorder.page.locator("input").fill("original-private");
        await recorder.page.locator("button").click();
        await recorder.page.waitForFunction(() => document.querySelector("button").textContent === "original-private");
        const events = recorder.poll();
        const source = recorder.source();
        assert.doesNotMatch(JSON.stringify(events) + source, /original-private/);
        assert.deepEqual(
            events.map((e) => e.type),
            ["navigation", "location", "fill-pending", "click"],
        );
        const replay = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
        recorder.mode("paused");
        await replay.default({ page: recorder.page, data: { input1: "bound-value" } });
        assert.equal(await recorder.page.locator("button").textContent(), "bound-value");
        assert.deepEqual(recorder.poll(), []);
    } finally {
        await recorder?.close();
        server.close();
    }
});
