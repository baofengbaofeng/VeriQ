/**
 * Compare the current OpenAPI and schema graph against a Git commit.
 * Bundle each version separately so a changed schema cannot affect both sides of the comparison.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";

function within(root, file) {
    const path = relative(root, file);
    return !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}

/**
 * Resolve local references before the bundler can access external resources.
 * Verify both the lexical path and its actual target. A shared prefix or a symlink cannot extend the allowed tree.
 * Internal fragments need no file lookup and a document can safely refer back to itself through other documents.
 */
export function verifyReferences(document, directories) {
    const allowed = (file) => directories.some((directory) => within(directory, file));
    const visited = new Set();
    const documents = [document];
    const decoder = new TextDecoder("utf-8", { fatal: true });
    while (documents.length) {
        const file = realpathSync(documents.pop());
        if (!allowed(file)) throw new Error(`Schema document escapes the contract directory: ${basename(file)}`);
        if (visited.has(file)) continue;
        visited.add(file);
        const pending = [JSON.parse(decoder.decode(readFileSync(file)))];
        while (pending.length) {
            const value = pending.pop();
            if (!value || typeof value !== "object") continue;
            for (const [key, ref] of Object.entries(value)) {
                if (key !== "$ref" && key !== "$dynamicRef") {
                    if (ref && typeof ref === "object") pending.push(ref);
                    continue;
                }
                if (typeof ref !== "string") throw new Error(`Invalid schema reference in ${basename(file)}`);
                const path = decodeURIComponent(ref.split(/[?#]/, 1)[0]);
                if (!path) continue;
                const target = resolve(dirname(file), path);
                if (/[:\\]/.test(path) || isAbsolute(path) || !allowed(target)) {
                    throw new Error(`Schema reference escapes the contract directory in ${basename(file)}`);
                }
                documents.push(target);
            }
        }
    }
}

// Resolve untrusted revision text as a commit before passing its hash to archive.
// Write the archive directly to disk so even large baselines avoid the child process output buffer limit.
function compare(base, control) {
    const cwd = resolve(import.meta.dirname, "..");
    const contracts = control ? "contracts" : "packages/contracts";
    const entry = control ? "openapi/v1/openapi.yaml" : "openapi/platform.yaml";
    // Control operations reuse both platform OpenAPI types and platform schemas. Archive those exact subtrees
    // from the same commit as the control entry point and constrain both comparisons to that same allowlist.
    const paths = ["packages/contracts/openapi", "packages/contracts/schemas"];
    if (control) paths.push("contracts/openapi", "contracts/schemas");
    const commit = execFileSync("git", ["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`], {
        cwd,
        encoding: "utf8",
    }).trim();
    const temporary = mkdtempSync(join(tmpdir(), "veriq-openapi-"));
    try {
        const archive = join(temporary, "baseline.tar");
        execFileSync("git", ["archive", `--output=${archive}`, commit, ...paths], { cwd });
        execFileSync("tar", ["-xf", archive, "-C", temporary]);
        const bundle = join(cwd, "packages/contracts/scripts/bundle-openapi.mjs");
        const bundled = [];
        for (const [name, tree] of [
            ["base", temporary],
            ["revision", cwd],
        ]) {
            const root = realpathSync(tree);
            const document = join(root, contracts, entry);
            verifyReferences(
                document,
                paths.map((path) => join(root, path)),
            );
            const output = join(temporary, `${name}.json`);
            execFileSync(process.execPath, [bundle, document, output], { cwd, stdio: "inherit" });
            bundled.push(output);
        }
        const result = spawnSync(
            "oasdiff",
            ["breaking", "--allow-external-refs=false", "--fail-on", "ERR", ...bundled],
            { cwd, stdio: "inherit" },
        );
        if (result.error?.code === "ENOENT") {
            console.error("oasdiff is required: go install github.com/oasdiff/oasdiff@v1.41.0");
            return 2;
        }
        if (result.error) throw result.error;
        return result.status ?? 1;
    } finally {
        rmSync(temporary, { recursive: true, force: true });
    }
}

function main() {
    const usage = "Usage: node scripts/check_openapi_compatibility.mjs [--control] [base]";
    let args;
    try {
        args = parseArgs({
            allowPositionals: true,
            options: { control: { type: "boolean" }, help: { type: "boolean", short: "h" } },
        });
    } catch {
        console.error(usage);
        return 2;
    }
    if (args.values.help) {
        console.log(usage);
        return 0;
    }
    if (args.positionals.length > 1) {
        console.error(usage);
        return 2;
    }
    try {
        return compare(args.positionals[0] ?? "HEAD", args.values.control);
    } catch (error) {
        console.error(`Cannot check OpenAPI compatibility: ${error.message}`);
        return 1;
    }
}

if (import.meta.main) process.exitCode = main();
