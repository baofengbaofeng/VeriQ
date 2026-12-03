/**
 * The Windows native build is an explicit development step, and binding.gyp lives in the native
 * subdirectory so dependency installation never compiles implicitly. The target pipeline uses the
 * pinned node-gyp and official Node headers, and on success copies only this run's official
 * guardian, addons, and limited credential helper into their fixed Runtime development layouts for
 * real role tests.
 */
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "win32") throw new Error("WINDOWS_NATIVE_BUILD_REQUIRED");
if (process.argv.length > 4 || (process.argv[3] !== undefined && process.argv[3] !== "--test-schedules"))
    throw new Error("NATIVE_BUILD_ARGUMENTS_INVALID");
const testSchedules = process.argv[3] === "--test-schedules";
const root = new URL("../", import.meta.url);
const options = ["rebuild", "--msvs_version=2022", "--directory", fileURLToPath(new URL("native/", root))];
if (process.argv[2]) options.push(`--devdir=${process.argv[2]}`);
/**
 * The official build explicitly disables the fault-scheduling and fault-test targets, and only a
 * command-line-specific argument may compile the standalone test binary. That switch neither
 * enables fault calls or exports in the production guardian or addons nor reads global environment
 * variables to grant runtime scheduling capability.
 */
options.push("--", `-Dveriq_native_tests=${testSchedules ? 1 : 0}`);
execFileSync(process.execPath, [fileURLToPath(new URL("node_modules/node-gyp/bin/node-gyp.js", root)), ...options], {
    stdio: "inherit",
});
await mkdir(new URL("build/Release/", root), { recursive: true });
for (const name of ["veriq_native.node", "veriq_guardian.exe"]) {
    await copyFile(new URL(`native/build/Release/${name}`, root), new URL(`build/Release/${name}`, root));
}
await mkdir(new URL("build/vault/", root), { recursive: true });
await copyFile(new URL("native/build/Release/veriq_vault.exe", root), new URL("build/vault/veriq_agent.exe", root));
if (testSchedules) {
    await mkdir(new URL("build/native-tests/", root), { recursive: true });
    for (const name of [
        "veriq_test_schedule.node",
        "veriq_guardian_scheduled.exe",
        "veriq_constructor_fault.node",
        "veriq_response_scheduled.node",
        "veriq_vault_wait.exe",
    ]) {
        await copyFile(new URL(`native/build/Release/${name}`, root), new URL(`build/native-tests/${name}`, root));
    }
}

/**
 * The SDK import diagnosis runs only when the build pipeline explicitly names an evidence
 * directory, and the tools come from the real VS installation resolved by the existing vswhere.
 * The fixed addon list, argument arrays, and output limits prevent arbitrary command or binary
 * collection, and normal product runs never read this switch.
 */
if (process.env.VERIQ_NATIVE_EVIDENCE) {
    const evidence = process.env.VERIQ_NATIVE_EVIDENCE;
    const programFiles = process.env["ProgramFiles(x86)"];
    if (!programFiles) throw new Error("NATIVE_IMPORT_TOOL_UNAVAILABLE");
    const vswhere = join(programFiles, "Microsoft Visual Studio/Installer/vswhere.exe");
    const installation = execFileSync(
        vswhere,
        [
            "-latest",
            "-products",
            "*",
            "-requires",
            "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
            "-property",
            "installationPath",
        ],
        { encoding: "utf8", timeout: 10000, maxBuffer: 65536 },
    ).trim();
    if (!installation || /[\r\n]/.test(installation)) throw new Error("NATIVE_IMPORT_TOOL_UNAVAILABLE");
    const toolVersion = (
        await readFile(join(installation, "VC/Auxiliary/Build/Microsoft.VCToolsVersion.default.txt"), "utf8")
    ).trim();
    if (!/^\d+\.\d+\.\d+$/.test(toolVersion)) throw new Error("NATIVE_IMPORT_TOOL_UNAVAILABLE");
    const dumpbin = join(installation, "VC/Tools/MSVC", toolVersion, "bin/Hostx64/x64/dumpbin.exe");
    /**
     * The tool and inspected modules are hashed in a streaming fashion only, recording the byte
     * identity bound to this run's actual import output; no system DLL is copied, and a tool version
     * string is never mistaken for proof that the compiler, runtime library, or all target systems
     * are pinned to the same version.
     */
    const hash = async (path) => {
        const digest = createHash("sha256");
        for await (const bytes of createReadStream(path)) digest.update(bytes);
        return digest.digest("hex");
    };
    const targets = [];
    let version;
    for (const name of [
        "veriq_native.node",
        "veriq_vault.exe",
        ...(testSchedules ? ["veriq_constructor_fault.node", "veriq_response_scheduled.node"] : []),
    ]) {
        const path = fileURLToPath(new URL(`native/build/Release/${name}`, root));
        const imports = execFileSync(dumpbin, ["/imports", path], {
            encoding: "utf8",
            timeout: 10000,
            maxBuffer: 256 * 1024,
        });
        await writeFile(join(evidence, `${name}.imports.log`), imports);
        /**
         * Only the title returned by a successful actual import command is used to record the tool
         * version, and a nonzero exit from a help switch cannot impersonate an execution failure or
         * success. Every module requires the same non-empty version title, and a real import error is
         * still thrown verbatim by execFileSync and blocks the build from passing.
         */
        const observedVersion = imports
            .split(/\r?\n/)
            .find((line) => /^Microsoft \(R\) COFF\/PE Dumper Version [0-9]+(?:\.[0-9]+)+\b/.test(line));
        if (!observedVersion || (version !== undefined && version !== observedVersion))
            throw new Error("NATIVE_IMPORT_TOOL_VERSION_UNAVAILABLE");
        version = observedVersion;
        const required =
            name === "veriq_vault.exe"
                ? ["CredReadW", "CredWriteW", "CredDeleteW", "CredFree", "CryptBinaryToStringA", "CryptStringToBinaryA"]
                : ["NtCreateFile", "NtSetInformationFile", "RtlNtStatusToDosError"];
        const matched =
            required.every((symbol) => new RegExp(`\\b${symbol}\\b`).test(imports)) &&
            (name === "veriq_vault.exe"
                ? /advapi32\.dll/i.test(imports) && /crypt32\.dll/i.test(imports)
                : /ntdll\.dll/i.test(imports));
        targets.push({ name, sha256: await hash(path), required, matched });
    }
    await writeFile(
        join(evidence, "native-imports.json"),
        JSON.stringify({ dumpbin, version, toolSha256: await hash(dumpbin), targets }, null, 4) + "\n",
    );
    if (targets.some((target) => !target.matched)) throw new Error("NATIVE_PRIVATE_IMPORTS_MISSING");
}
