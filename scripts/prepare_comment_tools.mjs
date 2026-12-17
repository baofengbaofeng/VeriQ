/**
 * Prepare the fixed PowerShell runtime from an explicitly supplied official archive.
 * Reporting the download location requires neither network access nor cache writes.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    chmodSync,
    copyFileSync,
    createReadStream,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    renameSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { join, posix, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";

import { VERSION } from "./comment_powershell.mjs";

const ASSETS = {
    "darwin-x64": [
        "powershell-7.6.6-osx-x64.tar.gz",
        "e325ed9f666894eb39a5ea52800b602da2fb4242bbe9747ceddb39cdc66de805",
    ],
    "darwin-arm64": [
        "powershell-7.6.6-osx-arm64.tar.gz",
        "6df833d094ebac1c1a74340d7b3437f4aaf5e03ce640484a1c4359f3ce8b3db1",
    ],
    "linux-x64": [
        "powershell-7.6.6-linux-x64.tar.gz",
        "ddbc4a2d113bbd46d283cfedcbcd117a70caefd7673f41f2b4e0000badf103bc",
    ],
    "linux-arm64": [
        "powershell-7.6.6-linux-arm64.tar.gz",
        "924829e54c983648f6f1419a2dc7f9433c861b2fb5bd57736ff096c24f133729",
    ],
    "win32-x64": ["PowerShell-7.6.6-win-x64.zip", "02fe458be20493fbdf43f61ea20610b811ee6c738ab1676c61b9cfcd1a33c860"],
};

/**
 * Only platforms with a reviewed release URL and digest are eligible for preparation.
 */
export function toolIdentity(target = process.platform + "-" + process.arch) {
    if (!Object.hasOwn(ASSETS, target)) throw new Error("POWERSHELL_TARGET_UNSUPPORTED");
    const [filename, sha256] = ASSETS[target];
    return {
        version: VERSION,
        target,
        sha256,
        url: `https://github.com/PowerShell/PowerShell/releases/download/v${VERSION}/${filename}`,
    };
}

/**
 * Check the executable and accompanying notices on every reuse, including cached installations.
 * Avoid loading personal profiles or including any process output in preparation diagnostics.
 */
function verifyRuntime(directory, binary) {
    for (const name of [binary, "LICENSE.txt", "ThirdPartyNotices.txt"]) {
        if (!lstatSync(join(directory, name), { throwIfNoEntry: false })?.isFile()) {
            throw new Error("POWERSHELL_ARCHIVE_CONTENTS_MISSING");
        }
    }
    const result = spawnSync(
        join(directory, binary),
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.ToString()"],
        {
            encoding: "utf8",
            env: { ...process.env, POWERSHELL_TELEMETRY_OPTOUT: "1" },
            timeout: 30000,
            maxBuffer: 65536,
            killSignal: "SIGKILL",
        },
    );
    if (result.error || result.status !== 0 || result.stdout.trim() !== VERSION) {
        throw new Error("POWERSHELL_VERSION_MISMATCH");
    }
}

/**
 * System tar supports the host's pinned format, including the Windows release ZIP via native bsdtar.
 * Clear option injection from the environment and reject warnings such as stripped absolute prefixes.
 */
function tar(args) {
    const binary = process.platform === "win32" ? join(process.env.SystemRoot, "System32/tar.exe") : "/usr/bin/tar";
    const env = { ...process.env, LC_ALL: "C" };
    delete env.TAR_OPTIONS;
    const result = spawnSync(binary, args, {
        env,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        timeout: 120000,
        killSignal: "SIGKILL",
    });
    if (result.error || result.status !== 0 || result.stderr) throw new Error("POWERSHELL_ARCHIVE_INVALID");
    return result.stdout;
}

/**
 * Reject absolute and parent paths, device streams and special files before extraction.
 * The release ZIP cannot contain links. Unix tar archives may use relative symlinks resolving
 * inside the staged directory, for example a library pointing at its versioned file.
 */
function extractArchive(archive, destination) {
    const lines = (text) => text.trimEnd().split(/\r?\n/);
    const paths = lines(tar(["-tf", archive]));
    const entries = lines(tar(["-tvf", archive]));
    if (paths.length !== entries.length) throw new Error("POWERSHELL_ARCHIVE_INVALID");
    const invalid = (path) => !path || path.startsWith("/") || path.includes(":") || path.split("/").includes("..");
    for (const [i, entry] of entries.entries()) {
        const path = paths[i].replaceAll("\\", "/");
        if (invalid(path)) throw new Error("POWERSHELL_ARCHIVE_PATH_INVALID");
        if (entry.startsWith("-") || entry.startsWith("d")) continue;
        if (entry.startsWith("l") && process.platform !== "win32") {
            const target = entry.split(" -> ")[1]?.replaceAll("\\", "/");
            if (target && !target.startsWith("/") && !invalid(posix.join(posix.dirname(path), target))) continue;
        }
        throw new Error("POWERSHELL_ARCHIVE_LINK_FORBIDDEN");
    }
    tar(["-xf", archive, "-C", destination]);
}

/**
 * Build cache parents one at a time to avoid following symlinks into unrelated installations.
 */
function cacheDirectory() {
    let directory = resolve(import.meta.dirname, "..");
    for (const name of ["work", "cache", "powershell-parser", VERSION]) {
        directory = join(directory, name);
        const stat = lstatSync(directory, { throwIfNoEntry: false });
        if (stat && !stat.isDirectory()) throw new Error("POWERSHELL_CACHE_LINK_FORBIDDEN");
        if (!stat) mkdirSync(directory);
    }
    return directory;
}

/**
 * Copy and hash the same bytes into a private staging area to avoid reopening an unchecked input.
 * Publish the complete runtime atomically only after checking both archive identity and tool version.
 */
async function prepare(path, identity) {
    const cache = cacheDirectory();
    const destination = join(cache, identity.target);
    const binary = identity.target.startsWith("win32-") ? "pwsh.exe" : "pwsh";
    const receipt = ".veriq-parser-tool.json";
    const temporary = mkdtempSync(join(cache, ".powershell-"));
    try {
        const archive = join(temporary, "release");
        const digest = createHash("sha256");
        copyFileSync(path, archive);
        for await (const chunk of createReadStream(archive)) digest.update(chunk);
        if (digest.digest("hex") !== identity.sha256) throw new Error("POWERSHELL_ARCHIVE_HASH_MISMATCH");
        const existing = lstatSync(destination, { throwIfNoEntry: false });
        if (existing) {
            if (!existing.isDirectory()) throw new Error("POWERSHELL_CACHE_LINK_FORBIDDEN");
            const file = join(destination, receipt);
            if (!lstatSync(file).isFile() || !isDeepStrictEqual(JSON.parse(readFileSync(file, "utf8")), identity)) {
                throw new Error("POWERSHELL_CACHE_IDENTITY_MISMATCH");
            }
            verifyRuntime(destination, binary);
        } else {
            const staged = join(temporary, "runtime");
            mkdirSync(staged);
            extractArchive(archive, staged);
            if (binary === "pwsh" && lstatSync(join(staged, binary)).isFile()) chmodSync(join(staged, binary), 0o755);
            verifyRuntime(staged, binary);
            writeFileSync(join(staged, receipt), JSON.stringify(identity, null, 4) + "\n", { flag: "wx" });
            renameSync(staged, destination);
        }
        return join(destination, binary);
    } finally {
        rmSync(temporary, { recursive: true, force: true });
    }
}

const usage = [
    "Usage: node scripts/prepare_comment_tools.mjs (--print-source | --archive PATH)",
    "  --print-source    Print the official URL and pinned SHA256 without downloading anything.",
    "  --archive PATH    Verify and install a previously downloaded official archive.",
].join("\n");

if (import.meta.main) {
    try {
        const { values } = parseArgs({
            options: {
                help: { type: "boolean", short: "h" },
                "print-source": { type: "boolean" },
                archive: { type: "string" },
            },
        });
        if (values.help) console.log(usage);
        else if (Boolean(values["print-source"]) === (values.archive !== undefined)) {
            console.error(usage);
            process.exitCode = 2;
        } else if (values["print-source"]) console.log(JSON.stringify(toolIdentity()));
        else console.log(await prepare(values.archive, toolIdentity()));
    } catch (error) {
        if (error.code?.startsWith("ERR_PARSE_ARGS_")) {
            console.error(usage);
            process.exitCode = 2;
        } else {
            console.error(/^POWERSHELL_[A-Z_]+$/.test(error.message) ? error.message : "POWERSHELL_PREPARATION_FAILED");
            process.exitCode = 1;
        }
    }
}
