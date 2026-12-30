import { createInterface } from "node:readline";
import { start } from "./browser.mjs";

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
let browser;
process.stdin.on("end", () => void browser?.close());
try {
    for await (const line of input) {
        const msg = JSON.parse(line);
        let reply = {};
        if (msg.op === "open" && !browser) {
            browser = await start(msg.origin);
            await browser.navigate(msg.path);
        } else if (msg.op === "navigate") reply = (await browser.navigate(msg.path)) ?? {};
        else if (msg.op === "mode") reply = await browser.mode(msg.mode);
        else if (msg.op === "choose") reply = await browser.choose(msg.target, msg.action);
        else if (msg.op === "capture") reply = browser.get(msg.capture, msg.query);
        else if (msg.op === "prepare") browser.prepare();
        else if (msg.op === "poll") reply = { events: browser.poll() };
        else if (msg.op === "snapshot") {
            browser.prepare();
            reply = { source: browser.source() };
        } else if (msg.op === "close") {
            reply = { source: browser.source() };
            await browser.close();
            browser = undefined;
        } else throw Error("INVALID_COMMAND");
        process.stdout.write(`${JSON.stringify(reply)}\n`);
        if (msg.op === "close") break;
    }
} catch {
    process.stdout.write('{"error":"RECORDING_FAILED"}\n');
} finally {
    input.close();
    await browser?.close();
    process.stdin.pause();
}
