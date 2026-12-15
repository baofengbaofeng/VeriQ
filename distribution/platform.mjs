// Packages can only be assembled and verified on the native host.
import { strict as assert } from "node:assert";
import fs from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const hosts = {
    "linux-x64": ["x86_64-unknown-linux-gnu", "linux64"],
    "win32-x64": ["x86_64-pc-windows-msvc", "win64"],
    "darwin-x64": ["x86_64-apple-darwin", "mac-x64"],
    "darwin-arm64": ["aarch64-apple-darwin", "mac-arm64"],
};

export function host(platform = process.platform, arch = process.arch) {
    const key = platform + "-" + arch;
    assert(Object.hasOwn(hosts, key), "unsupported package platform");
    const [target, chrome] = hosts[key];
    const windows = platform === "win32";
    return {
        platform,
        target,
        chrome,
        windows,
        label: key.replace("win32", "windows").replace("darwin", "macos"),
        suffix: windows ? ".exe" : "",
    };
}

export const native = host();
export const portable = (path) => path.split(sep).join("/");
export function launcher(role, system = native) {
    return role + (system.windows && role === "veriq-desktop" ? ".cmd" : system.suffix);
}

// The macOS Chrome framework uses relative links to Versions/Current. Preserve
// their exact text for code signing. No other tree may introduce links.
export function browserLink(path, root) {
    const link = fs.readlinkSync(path);
    const inside = (base, dest) => {
        const name = relative(base, dest);
        assert(name && !isAbsolute(name) && !name.split(sep).includes(".."), "browser link escapes package");
    };
    assert(!isAbsolute(link), "absolute browser link");
    inside(root, resolve(dirname(path), link));
    inside(fs.realpathSync(root), fs.realpathSync(path));
    return link;
}

export function archiveTools(run) {
    const tar = native.windows ? join(process.env.SystemRoot, "System32/tar.exe") : "tar";
    const options = { env: { ...process.env, LC_ALL: "C", TAR_OPTIONS: "", GZIP: "", COPYFILE_DISABLE: "1" } };
    return {
        pack(path, stage) {
            const flags =
                native.platform === "linux"
                    ? [
                          "--sort=name",
                          "--format=gnu",
                          "--mtime=@0",
                          "--owner=0",
                          "--group=0",
                          "--numeric-owner",
                          "--mode=u+rwX,go+rX,go-w",
                          "--use-compress-program=gzip -n -1",
                          "-cf",
                      ]
                    : ["-czf"];
            run(tar, [...flags, path, "-C", stage, "."], options);
        },
        extract(path, stage) {
            const entries = run(tar, ["-tzf", path], options).trim().split(/\r?\n/);
            for (const name of entries) {
                assert(
                    name.startsWith("./") &&
                        !name.includes("\\") &&
                        !name.includes(":") &&
                        !name.split("/").includes(".."),
                    "unsafe archive path",
                );
            }
            run(tar, ["--no-same-owner", "--no-same-permissions", "-xkzf", path, "-C", stage], options);
        },
    };
}

export function validatedTarget(manifest) {
    assert.equal(manifest.target, native.target, "foreign package");
    assert(native.platform === "linux" || manifest.product !== "server", "Server requires Linux x64");
}
