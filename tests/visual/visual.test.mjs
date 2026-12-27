import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromiumOptions, hash } from "./environment.mjs";
import { checkInventory, scenarioPlan, webRoutes } from "./scenarios.mjs";

test("Linux keeps the Chromium path and macOS can use Playwright's pinned shell", () => {
    assert.deepEqual(chromiumOptions("linux"), { executablePath: "/usr/bin/chromium" });
    assert.deepEqual(chromiumOptions("darwin"), {});
    for (const platform of ["linux", "darwin"])
        assert.deepEqual(chromiumOptions(platform, "/opt/chrome"), { executablePath: "/opt/chrome" });
    assert.throws(() => chromiumOptions("unsupported", "/opt/chrome"), /Unsupported/);
});

test("only the route column contributes pages, including all addresses in a grouped row", () => {
    const table = "| `/login` | page |\n| `/runtimes` | page |\n| `/a`、`/b` | see `/other` |";
    assert.deepEqual(webRoutes(table), ["/login", "/runtimes", "/a", "/b", "/unregistered"]);
    assert.throws(() => webRoutes("| `/login` | page |"), /Missing primary/);
    const duplicated = [table, "| `/a` | duplicate |"].join("\n");
    assert.throws(() => webRoutes(duplicated), /Duplicate/);
});

test("the expected keys cannot be replaced even if both runs have the same count", async () => {
    for (const target of ["web", "panel"]) {
        const { expected } = await scenarioPlan(target);
        const inventory = Object.fromEntries([...expected].map((key) => [key, {}]));
        checkInventory(expected, inventory);
        delete inventory[expected.values().next().value];
        inventory.wrong = {};
        assert.throws(() => checkInventory(expected, inventory), /Scenario inventory mismatch/);
    }
});

test("the checker rejects copied runs, missing font evidence, platform drift and unrecorded changes", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "veriq-visual-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const paths = [join(dir, "first"), join(dir, "repeat")];
    const { expected } = await scenarioPlan("panel");
    const fonts = { cjk: hash("cjk"), mono: hash("mono"), latin: hash("latin"), outfit: hash("outfit") };
    const environment = {
        platform: "linux",
        architecture: "x64",
        system: "fixture",
        kernel: "fixture",
        browser: "fixture",
        playwright: "fixture",
        clock: "2026-12-02T12:30:00.000Z",
        timezone: "UTC",
        fonts,
    };
    const inventory = {};
    for (const path of paths) {
        await mkdir(path);
        for (const name of expected) {
            await writeFile(join(path, `${name}.txt`), "geometry");
            await writeFile(join(path, `${name}.png`), "pixels");
            inventory[name] = { png: hash("pixels"), structure: hash("geometry"), interaction: name };
        }
    }
    const first = { captureId: randomUUID(), environment, inventory };
    const repeat = { ...first, captureId: randomUUID() };
    const save = (index, record) => writeFile(join(paths[index], "inventory.json"), JSON.stringify(record));
    const compare = () =>
        execFileSync(process.execPath, [fileURLToPath(new URL("./compare.mjs", import.meta.url)), "panel", ...paths], {
            stdio: "pipe",
        });
    await save(0, first);
    await save(1, first);
    assert.throws(compare, /Independent capture IDs/);
    await save(1, { ...repeat, environment: { ...environment, fonts: {} } });
    assert.throws(compare, /Missing font fingerprint/);
    await save(1, { ...repeat, environment: { ...environment, platform: "darwin" } });
    assert.throws(compare, /Missing font fingerprint: system/);
    await save(1, {
        ...repeat,
        environment: {
            ...environment,
            platform: "darwin",
            fonts: { ...fonts, system: hash("system"), arial: hash("arial") },
        },
    });
    assert.throws(compare, /Environment, font or native lifecycle mismatch/);
    const key = expected.values().next().value;
    await save(1, { ...repeat, inventory: { ...inventory, [key]: { ...inventory[key], interaction: "other" } } });
    assert.throws(compare, /interaction changed/);
    await save(1, repeat);
    compare();
    for (const extension of ["png", "txt"]) {
        const file = join(paths[1], `${key}.${extension}`);
        await writeFile(file, "changed");
        assert.throws(compare, /does not match the inventory/);
        await writeFile(file, extension === "png" ? "pixels" : "geometry");
    }
    await writeFile(join(paths[1], "unregistered.txt"), "unexpected");
    assert.throws(compare, /File inventory changed/);
});
