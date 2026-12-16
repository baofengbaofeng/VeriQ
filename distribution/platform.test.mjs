import { strict as assert } from "node:assert";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { verifyDirectories } from "./lifecycle.mjs";
import { host, native, launcher, validatedTarget, browserLink } from "./platform.mjs";

test("product targets and pinned Chromium folders follow the native process", () => {
    for (const [os, arch, label, target, chrome] of [
        ["linux", "x64", "linux-x64", "x86_64-unknown-linux-gnu", "linux64"],
        ["win32", "x64", "windows-x64", "x86_64-pc-windows-msvc", "win64"],
        ["darwin", "x64", "macos-x64", "x86_64-apple-darwin", "mac-x64"],
        ["darwin", "arm64", "macos-arm64", "aarch64-apple-darwin", "mac-arm64"],
    ]) {
        const system = host(os, arch);
        assert.deepEqual([system.label, system.target, system.chrome], [label, target, chrome]);
        assert.equal(launcher("veriq-agent", system), os === "win32" ? "veriq-agent.exe" : "veriq-agent");
        assert.equal(launcher("veriq-desktop", system), os === "win32" ? "veriq-desktop.cmd" : "veriq-desktop");
        if (native.target !== target)
            assert.throws(() => validatedTarget({ target, product: "cli" }), /foreign package/);
        else validatedTarget({ target, product: "cli" });
    }
    assert.throws(() => host("linux", "arm64"), /unsupported/);
    assert.throws(() => host("win32", "ia32"), /unsupported/);
});
test(
    "Chrome framework links preserve their targets but cannot escape the browser tree",
    { skip: native.windows },
    (t) => {
        const dir = fs.mkdtempSync(join(tmpdir(), "veriq-framework-"));
        t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
        const root = join(dir, "chrome");
        fs.mkdirSync(join(root, "Versions/1254/Resources"), { recursive: true });
        fs.symlinkSync("1254", join(root, "Versions/Current"));
        fs.symlinkSync("Versions/Current/Resources", join(root, "Resources"));
        assert.equal(browserLink(join(root, "Resources"), root), "Versions/Current/Resources");
        // macOS places the temporary directory under an alias of /private/var.
        const alias = join(dir, "alias");
        fs.symlinkSync("chrome", alias);
        assert.equal(browserLink(join(alias, "Resources"), alias), "Versions/Current/Resources");
        fs.symlinkSync(dir, join(root, "Absolute"));
        fs.symlinkSync("..", join(root, "Outside"));
        fs.symlinkSync("Outside", join(root, "Chain"));
        for (const name of ["Absolute", "Outside", "Chain"])
            for (const base of [root, alias]) assert.throws(() => browserLink(join(base, name), base), /browser link/);
    },
);

test("directory inventory never follows Chromium framework aliases", { skip: native.windows }, (t) => {
    const root = fs.mkdtempSync(join(tmpdir(), "veriq-directory-test-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(join(root, "Versions/1254/Resources/en"), { recursive: true });
    fs.writeFileSync(join(root, "Versions/1254/Resources/en/chrome.pak"), "bytes");
    fs.symlinkSync("1254", join(root, "Versions/Current"));
    fs.symlinkSync("Versions/Current/Resources", join(root, "Resources"));
    const entries = [
        { path: "Versions/1254/Resources/en/chrome.pak" },
        { path: "Versions/Current", link: "1254" },
        { path: "Resources", link: "Versions/Current/Resources" },
    ];
    verifyDirectories(root, entries);
    fs.mkdirSync(join(root, "Versions/1254/Resources/untracked"));
    assert.throws(() => verifyDirectories(root, entries), /unmanaged directory/);
});
