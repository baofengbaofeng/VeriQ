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
            '<input type="password"><button ' +
                "onclick=\"this.textContent=document.querySelector('input').value\">Set</button>",
        );
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    let recorder;
    try {
        recorder = await start(origin, true, true);
        await assert.rejects(recorder.navigate("//elsewhere.example"));
        await assert.rejects(recorder.navigate("/?token=do-not-record"));
        await assert.rejects(recorder.navigate("/redirect"));
        await recorder.navigate("/");
        assert.deepEqual(await recorder.mode("record"), { path: "/" });
        await recorder.page.locator("input").fill("original-private");
        await recorder.page.locator("button").click();
        await recorder.page.waitForFunction(
            () => document.querySelector("button").textContent === "original-private",
        );
        const events = recorder.poll();
        const source = recorder.source();
        assert.doesNotMatch(JSON.stringify(events) + source, /original-private/);
        assert.deepEqual(
            events.map((e) => e.type),
            ["navigation", "location", "fill-pending", "click"],
        );
        const replay = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
        recorder.prepare();
        recorder.prepare();
        assert.deepEqual(await recorder.mode("record"), { denied: true });
        assert.deepEqual(await recorder.navigate("/"), { denied: true });
        assert.deepEqual(await recorder.choose("id", "click"), { denied: true });
        await replay.default({ page: recorder.page, data: { input1: "bound-value" } });
        assert.equal(await recorder.page.locator("button").textContent(), "bound-value");
        assert.deepEqual(recorder.poll(), []);
        assert.equal(recorder.source(), source);
    } finally {
        await recorder?.close();
        server.close();
    }
});

test("annotations retain one explicit, scoped capture without granting the page a recording bridge", async () => {
    const server = createServer((_, res) => {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(`<button onclick="window.pressed=true">Save</button>
          <input type="text" id="title">
          <select id="city"><option value="c1">上海</option><option value="c2">北京</option></select>
          <form id="login"><select id="private"><option value="hidden-credential">Name</option></select>
          <input type="password"></form>
          <table><thead><tr><th>Name</th><th>Count</th></tr></thead>
          <tbody><tr><td>Oak<span hidden>secret</span></td><td>7</td></tr>
          <tr><td>Pine<input value="secret"></td><td>8</td></tr></tbody></table>
          <ul><li>First</li><li>Second</li></ul>`);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    let r;
    try {
        r = await start(`http://127.0.0.1:${server.address().port}`, true, true);
        await r.navigate("/");
        r.poll();
        const { page } = r;
        await page.evaluate(() => {
            document.querySelector("button").click();
            delete window.pressed;
            document
                .querySelector("button")
                .dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true }));
        });
        assert.deepEqual(
            await page.evaluate(() => [
                typeof window.veriqObserver,
                typeof window.sendRecording,
                typeof window.veriqRecord,
            ]),
            ["undefined", "undefined", "undefined"],
        );
        assert.deepEqual(r.poll(), []);
        async function target(selector, kind) {
            const loc = page.locator(selector);
            const box = await loc.boundingBox();
            await page.mouse.click(box.x + 4, box.y + 4);
            let [event] = r.poll();
            for (let i = 0; !event && i < 50; i++) {
                await new Promise((resolve) => setTimeout(resolve, 20));
                [event] = r.poll();
            }
            assert.equal(event?.type, "annotation-target", selector);
            assert.equal(event.kind, kind);
            return event;
        }
        const button = await target("button", "generic");
        assert.equal(await page.evaluate(() => window.pressed), undefined);
        assert.deepEqual(await r.choose(button.id, "extractData"), { denied: true });
        await r.choose(button.id, "catalog");
        assert.equal(r.poll()[0]?.action, "catalog");
        const input = await target("#title", "text");
        await r.choose(input.id, "fill");
        assert.equal(r.poll()[0]?.action, "fill");
        const forbidden = await target("#private", "generic");
        assert.deepEqual(await r.choose(forbidden.id, "captureOptions"), { denied: true });
        const city = await target("#city", "select");
        assert.deepEqual(await r.choose(button.id, "click"), { denied: true });
        await r.choose(city.id, "captureOptions");
        const [options] = r.poll();
        assert.deepEqual(options.preview, { count: 2 });
        assert.doesNotMatch(JSON.stringify(options), /上海|北京|hidden-credential/);
        assert.deepEqual(r.get(options.id, { sort: "position:desc", size: 1 }).items, [
            { key: "row_2", cells: ["北京", "c2"] },
        ]);
        assert.equal(r.get(options.id, { page: 2, size: 1 }).items[0].key, "row_2");
        assert.equal(r.get(options.id, { q: "上海" }).total, 1);
        assert.deepEqual(r.get(options.id, { size: 101 }), { denied: true });
        assert.equal(r.get(options.id).options[0].value, "c1");
        const table = await target("td >> nth=0", "table");
        assert.deepEqual(r.get(options.id), { denied: true });
        await r.choose(table.id, "extractData");
        const [rows] = r.poll();
        assert.deepEqual(rows.preview, { columns: ["Name", "Count"], count: 2 });
        assert.deepEqual(r.get(rows.id).table.rows, [
            ["Oak", "7"],
            ["Pine", "8"],
        ]);
        const list = await target("li >> nth=0", "list");
        await page.locator("ul").evaluate((el) => el.remove());
        await r.choose(list.id, "extractData");
        assert.equal(r.poll()[0]?.code, "DATA_UNAVAILABLE");
        const again = await target("#city", "select");
        await r.choose(again.id, "captureOptions");
        const capture = r.poll()[0].id;
        await page.evaluate(() => history.pushState({}, "", "/second"));
        await page.waitForURL("**/second");
        assert.deepEqual(r.get(capture), { denied: true });
        const replaced = await target("#city", "select");
        await r.choose(replaced.id, "captureOptions");
        const newer = r.poll()[0].id;
        await r.mode("paused");
        assert.deepEqual(r.get(newer), { denied: true });
        assert.deepEqual(r.get(capture), { denied: true });
        await r.mode("annotate");
        await r.navigate("/");
        assert.deepEqual(await r.choose(again.id, "captureOptions"), { denied: true });
        assert.doesNotMatch(r.source(), /上海|北京|hidden-credential|secret/);
    } finally {
        await r?.close();
        server.close();
    }
});
