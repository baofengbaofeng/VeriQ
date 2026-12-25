// Run from the VeriQ root. The manifest is a lower bound, supplemented by runtime discoveries.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ts = createRequire(resolve("apps/web/package.json"))("typescript");
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const hash = (data) => createHash("sha256").update(data).digest("hex");
const scopes = ["web", "desktop", "native", "server"];

// Keep each invocation distinct, including controls in conditional JSX and multiple handlers on one element.
function controls(file, bytes, ids) {
    const source = ts.createSourceFile(file, bytes.toString(), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    assert.equal(source.parseDiagnostics.length, 0, file);
    function visit(node) {
        if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
            const tag = node.tagName.getText(source);
            const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
            const site = "ui:" + file + ":" + (line + 1) + ":" + (character + 1) + ":" + tag;
            const attrs = node.attributes.properties.filter(ts.isJsxAttribute).map((a) => a.name.getText(source));
            const handlers = attrs.filter((name) => /^on[A-Z]/.test(name));
            const interactive = /^(a|button|input|select|textarea|option|dialog|summary|form|details|fieldset)$/;
            if (/^[A-Z]/.test(tag) || tag.includes(".") || interactive.test(tag) || attrs.includes("role")) {
                ids.push(site);
            }
            for (const handler of handlers) ids.push(site + ":" + handler);
        }
        ts.forEachChild(node, visit);
    }
    visit(source);
}

async function discover() {
    const { inventory } = await import(pathToFileURL(resolve("scripts/source_inventory.mjs")));
    const ids = [];
    const digest = createHash("sha256");
    const api = "contracts/openapi/v1/openapi.yaml";
    const ipc = "apps/desktop/src-tauri/operations.json";
    const files = new Set(inventory(".").map(({ path }) => path));
    // Include configuration, contracts and source languages not handled by the comment checker.
    const listed = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
    });
    for (const file of listed.split("\0")) {
        if (!/\.(?:json|toml|ya?ml|py|proto|graphql|vue|svelte|xml|wit|kts?|gradle|rb|lua|mdx|lock)$/.test(file))
            continue;
        if (/^(?:var|\.superpowers)\//.test(file)) continue;
        if (statSync(file, { throwIfNoEntry: false })?.isFile()) files.add(file);
    }
    files.add(api);
    files.add(ipc);
    for (const file of [...files].sort()) {
        const bytes = readFileSync(file);
        digest.update(JSON.stringify([file, hash(bytes)]));
        ids.push("source:" + file);
        if (/^(apps|packages)\/[^/]+\/src\/.+\.[jt]sx$/.test(file)) controls(file, bytes, ids);
    }
    for (const [path, route] of Object.entries(read(api).paths)) {
        for (const method of Object.keys(route)) {
            if (/^(get|post|put|patch|delete|options|head|trace)$/.test(method)) {
                ids.push("server:" + method.toUpperCase() + " " + path);
            }
        }
    }
    for (const name of Object.keys(read(ipc))) ids.push("native:" + name);
    for (const kind of ["source", "ui", "server", "native"]) {
        assert(
            ids.some((id) => id.startsWith(kind + ":")),
            "Empty inventory " + kind,
        );
    }
    const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    return { revision, digest: digest.digest("hex"), ids };
}

// A source review cannot cover a runtime action. Native command evidence must come from the host.
function accepts(id, mode) {
    const kind = id.split(":")[0];
    if (kind !== "ui") return kind === mode;
    if (id.startsWith("ui:apps/desktop/")) return mode === "desktop" || mode === "native";
    return ["web", "desktop", "native"].includes(mode);
}

function check(snapshot, planPath, resultPath) {
    const { scenarios, ...baseline } = read(planPath);
    assert.deepEqual(baseline, snapshot, "Inventory changed. Regenerate and reconcile both versions.");
    const catalog = new Set(snapshot.ids);
    const expected = new Set(catalog);
    for (const scope of scopes) {
        assert(
            scenarios.some((s) => s.scope === scope),
            "Missing scenarios for " + scope,
        );
    }
    const filled = (value) => typeof value === "string" && value.trim().length > 0;
    const linked = new Set();
    for (const { scope, id, steps, outcome, targets } of scenarios) {
        assert(scopes.includes(scope) && [id, steps, outcome].every(filled), "Incomplete scenario " + id);
        assert(Array.isArray(targets) && targets.length > 0, "Missing targets for " + id);
        for (const target of targets) {
            assert(catalog.has(target), "Unknown target " + target);
            if (!target.startsWith("source:")) assert(accepts(target, scope), "Wrong scope for " + target);
            linked.add(target);
        }
        expected.add(scope + ":case:" + id);
    }
    assert.equal(expected.size, snapshot.ids.length + scenarios.length, "Duplicate target");
    const unlinked = snapshot.ids.filter((id) => !id.startsWith("source:") && !linked.has(id));
    const total = expected.size;
    const results = read(resultPath);
    assert.equal(results.plan, hash(readFileSync(planPath)), "Stale evidence plan");
    const seen = new Set();
    for (const { id, status, mode, actual, evidence } of results.rows) {
        assert(expected.has(id) && !seen.has(id), "Unknown or duplicate result " + id);
        seen.add(id);

        if (status !== "pass" || !accepts(id, mode) || !filled(actual) || !filled(evidence)) continue;
        const file = statSync(resolve(dirname(resultPath), evidence), { throwIfNoEntry: false });
        if (file?.isFile() && file.size > 0) expected.delete(id);
    }
    console.log(JSON.stringify({ total, unlinked, pending: [...expected] }, null, 2));
    if (unlinked.length || expected.size) process.exitCode = 1;
}

const [command, plan, results] = process.argv.slice(2);
if (command === "list") console.log(JSON.stringify({ ...(await discover()), scenarios: [] }, null, 2));
else if (command === "seal" && plan) console.log(hash(readFileSync(plan)));
else if (command === "check" && plan && results) check(await discover(), plan, results);
else throw Error("Use list, seal PLAN or check PLAN RESULTS");
