// Native offline lifecycle. Use a private, operator-controlled root per product.
// Application state, secrets and database migrations remain outside releases/.
import { strict as assert } from "node:assert";
import fs from "node:fs";
import { native, launcher, portable } from "./platform.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { dirname, isAbsolute, join, resolve } from "node:path";

function powershell(path, script) {
    execFileSync(
        join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"),
        [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "$ErrorActionPreference='Stop';$env:PSModulePath=$PSHOME+'\\Modules';" + script,
        ],
        { timeout: 30000, env: { ...process.env, VERIQ_CHECK_PATH: path } },
    );
}

function realFolder(path, create = false) {
    if (create) fs.mkdirSync(path, { recursive: true, mode: 0o750 });
    assert.equal(fs.realpathSync(path), path, "linked installation path");
    const stat = fs.lstatSync(path);
    assert(stat.isDirectory());
    if (native.windows) {
        // Inspect SIDs, not localized account names. Inherited write access by
        // a different interactive user would allow replacement after validation.
        powershell(
            path,
            `
          $acl = [IO.Directory]::GetAccessControl($env:VERIQ_CHECK_PATH)
          $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
          $trusted = @($me,'S-1-5-18','S-1-5-32-544')
          if ($trusted -notcontains $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value) ` +
                `{ throw 'Untrusted owner' }
          foreach ($ace in $acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])) {
            if ($ace.AccessControlType -eq 'Allow' -and ` +
                `($ace.FileSystemRights.value__ -band 0xD0156) -and $trusted ` +
                `-notcontains $ace.IdentityReference.Value) { throw 'Shared installation directory' }
          }`,
        );
        return;
    }
    assert.ok(stat.uid === process.getuid() && !(stat.mode & 0o022), "private installation directory required");
}

function entry(path) {
    return fs.lstatSync(path, { throwIfNoEntry: false });
}

function inactive(releases) {
    if (native.windows) {
        powershell(
            releases,
            `
          $prefix = $env:VERIQ_CHECK_PATH + [IO.Path]::DirectorySeparatorChar
          $link = (Join-Path (Split-Path $env:VERIQ_CHECK_PATH) 'current') + [IO.Path]::DirectorySeparatorChar
          foreach ($proc in Get-CimInstance Win32_Process) {
            if ($proc.ExecutablePath -and ` +
                `($proc.ExecutablePath.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase) -or ` +
                `$proc.ExecutablePath.StartsWith($link,[StringComparison]::OrdinalIgnoreCase))) ` +
                `{ throw 'Active product process' }
          }`,
        );
        return;
    }
    if (native.platform === "darwin") {
        const result = execFileSync("/bin/ps", ["-awwxo", "comm="], { encoding: "utf8", maxBuffer: 8388608 });
        const link = join(dirname(releases), "current") + "/";
        assert(
            result.trim() &&
                !result.split("\n").some((name) => name.startsWith(releases + "/") || name.startsWith(link)),
            "active product process",
        );
        return;
    }
    for (const pid of fs.readdirSync("/proc")) {
        if (!/^\d+$/.test(pid)) continue;
        let exe;
        try {
            exe = fs.readlinkSync("/proc/" + pid + "/exe");
        } catch (error) {
            if (["ENOENT", "EACCES", "EPERM", "ESRCH"].includes(error.code)) continue;
            throw error;
        }
        assert.ok(!exe.startsWith(releases + "/"), "active product process");
    }
}

function newer(next, old) {
    const a = next.split(".").map(BigInt);
    const b = old.split(".").map(BigInt);
    const first = a.findIndex((part, i) => part !== b[i]);
    return first !== -1 && a[first] > b[first];
}

function safeTree(path, manifest, collect) {
    assert.deepEqual(
        collect(path).filter((f) => f.path !== "manifest.json"),
        manifest.files,
        "modified installation",
    );
    verifyDirectories(path, manifest.files);
}

// collect() checks file bytes and the exact allowed Chromium link targets.
// Node recursive readdir without Dirents follows directory links and lists
// Versions/Current twice. Walk only physical directories, including empty ones.
export function verifyDirectories(path, files) {
    const dirs = new Set();
    for (const file of files) {
        for (let dir = dirname(file.path); dir !== "."; dir = dirname(dir)) dirs.add(portable(dir));
    }
    const pending = [""];
    while (pending.length) {
        const base = pending.pop();
        for (const entry of fs.readdirSync(join(path, base), { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            const name = join(base, entry.name);
            assert.ok(dirs.has(portable(name)), "unmanaged directory");
            pending.push(name);
        }
    }
}

export function manage({ command, opts, productMap, target, verify, digest, collect }) {
    assert.ok(Object.hasOwn(productMap, opts.product), "specify one product");
    assert.ok(
        isAbsolute(opts.root) && dirname(resolve(opts.root)) !== resolve(opts.root),
        "absolute installation root required",
    );
    const root = resolve(opts.root),
        releases = join(root, "releases"),
        current = join(root, "current");
    realFolder(root, command === "install");
    const file = join(root, ".veriq-install.lock");
    const linux = native.platform === "linux";
    const lock = linux
        ? fs.openSync(root, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
        : fs.openSync(file, "wx", 0o600);
    try {
        if (linux) {
            // flock on the inherited descriptor remains held on our open file description.
            assert.equal(
                spawnSync("flock", ["-xn", "3"], { stdio: ["ignore", "ignore", "inherit", lock] }).status,
                0,
                "active installation or service",
            );
        }
        realFolder(releases, command === "install");
        const previous = entry(current);
        const names = fs.readdirSync(releases);
        if (command === "install") {
            assert.ok(!previous && !names.length, "installation already exists");
        } else {
            assert.ok(previous?.isSymbolicLink(), "managed current link required");
        }
        inactive(releases);
        const old = previous && fs.readlinkSync(current);
        let from;
        for (const name of names) {
            const path = join(releases, name);
            realFolder(path);
            const file = join(path, "manifest.json");
            assert.ok(entry(file)?.isFile(), "missing manifest");
            const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
            assert.equal(manifest.schema, 1);
            assert.equal(manifest.product, opts.product);
            assert.equal(manifest.target, target);
            assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
            assert.equal(name, [manifest.product, manifest.version, digest(file)].join("-"), "unmanaged release");
            safeTree(path, manifest, collect);
            if (old === (native.windows ? path : "releases/" + name)) from = manifest.version;
        }
        if (previous) assert.ok(from, "unmanaged current link");
        if (command === "uninstall") {
            fs.unlinkSync(current);
            for (const name of names) fs.rmSync(join(releases, name), { recursive: true });
            console.log("Removed verified releases. External state retained.");
            return;
        }
        const stage = fs.mkdtempSync(join(root, ".verify-"));
        try {
            const path = join(stage, "candidate");
            const manifest = verify(stage, path);
            assert.equal(manifest.product, opts.product, "wrong product");
            assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
            if (command === "rollback") assert.ok(newer(from, manifest.version), "rollback must decrease the version");
            else if (from) assert.ok(newer(manifest.version, from), "upgrade must increase the version");
            for (const role of manifest.roles) fs.accessSync(join(path, "bin", launcher(role)), fs.constants.X_OK);
            if (opts.product === "server") assert.ok(fs.statSync(join(path, "web/index.html")).size > 0);
            const name = [manifest.product, manifest.version, digest(join(path, "manifest.json"))].join("-");
            // A rollback can only reactivate an installed tree. Both its signed
            // candidate and every retained file were verified in this lock.
            const retained = names.includes(name);
            if (command === "rollback") assert.ok(retained, "rollback requires an installed verified release");
            if (!retained) assert.ok(!entry(join(releases, name)));
            const next = join(stage, "current");
            if (native.windows) fs.symlinkSync(join(releases, name), next, "junction");
            else fs.symlinkSync("releases/" + name, next);
            inactive(releases);
            if (!retained) fs.renameSync(path, join(releases, name));
            try {
                // Windows cannot rename over an existing directory junction.
                // Retain it until the replacement has been activated.
                const saved = join(stage, "previous");
                if (native.windows && previous) fs.renameSync(current, saved);
                try {
                    fs.renameSync(next, current);
                } catch (error) {
                    if (entry(saved)) fs.renameSync(saved, current);
                    throw error;
                }
            } catch (error) {
                if (!retained) fs.renameSync(join(releases, name), path);
                throw error;
            }
            console.log("Activated " + opts.product + " " + manifest.version);
        } finally {
            fs.rmSync(stage, { recursive: true, force: true });
        }
    } finally {
        fs.closeSync(lock);
        if (!linux) fs.unlinkSync(file);
    }
}
