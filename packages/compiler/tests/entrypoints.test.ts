import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { expect, it } from "vitest";
import { snapshot } from "./helpers.js";

// Run each shipped entry in a new Node process. Loader hooks must never
// escape into Vitest or depend on a development TypeScript loader.
function compile(entry: "control" | "editor", input: string) {
    const result = spawnSync(process.execPath, ["src/" + entry + ".mjs"], {
        input, encoding: "utf8", timeout: 20_000, maxBuffer: 8 * 1024 * 1024,
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    return JSON.parse(result.stdout);
}

it("preserves compiler inventory and exits with one structured rejection for invalid sources", () => {
    const good = compile("control", "export default async function test({page}) { await page.goto('/'); }");
    expect(good.diagnostics).toEqual([]);
    expect(good.inventory.steps).toEqual([1]);
    expect(good.script).toContain("page.goto");
    for (const source of ["", "export default async function a() { process.exit(); }", "// @ts-ignore\n" +
        "export default async function a() {}"]) {
        const rejected = compile("control", source);
        expect(rejected.diagnostics).toHaveLength(1);
        expect(rejected.script).toBeUndefined();
    }
}, 60_000);

it("compiles an editor snapshot without executing it and rejects changed content", () => {
    const source = snapshot();
    const result = compile("editor", JSON.stringify(source));
    expect(result.diagnostics).toEqual([]);
    const bundle = JSON.parse(result.bundle);
    expect(bundle.sourceHash).toBe(source.sourceHash);
    expect(bundle.files["source/context.js"]).toBeTruthy();
    const rejected = compile("editor", JSON.stringify({ ...source, sourceHash: "0".repeat(64) }));
    expect(rejected.bundle).toBeUndefined();
    expect(rejected.diagnostics.some((item: { code: string }) => item.code === "SOURCE_HASH_MISMATCH")).toBe(true);
}, 60_000);

it("emits no publishable output on malformed JSON or an interrupted stdin", async () => {
    const malformed = spawnSync(process.execPath, ["src/editor.mjs"], { input: "{", encoding: "utf8", timeout: 20000 });
    expect(malformed.error).toBeUndefined();
    expect(malformed.status).not.toBe(0);
    expect(malformed.stdout).toBe("");
    // Withhold EOF. The child cannot finish reading and must be reclaimed
    // by its parent when the deadline expires, even with valid partial bytes.
    const child = spawn(process.execPath, ["src/control.mjs"], { timeout: 500 });
    let output = "";
    child.stdout.on("data", (data) => (output += data));
    child.stdin.on("error", () => {});
    child.stdin.write("export default async");
    const [code, signal] = await once(child, "close");
    expect(code === null || code !== 0).toBe(true);
    expect(child.killed).toBe(true);
    if (process.platform !== "win32") expect(signal).toBe("SIGTERM");
    expect(output).toBe("");
}, 30_000);
