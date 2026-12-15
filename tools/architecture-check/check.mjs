import { execFileSync } from "node:child_process";
import { relative } from "node:path";
import assert from "node:assert/strict";

const graph = JSON.parse(execFileSync("cargo", ["metadata", "--format-version=1", "--no-deps", "--locked"]));
const roots = new Map(graph.packages.map((p) => [p.name, relative(process.cwd(), p.manifest_path)]));
const violation = [];
for (const pkg of graph.packages) {
    const from = roots.get(pkg.name);
    for (const dep of pkg.dependencies) {
        const to = roots.get(dep.name) ?? dep.name;
        const reject = () => violation.push(from + " -> " + to);
        if (from.startsWith("crates/") && (/^apps\//.test(to) || /^tauri|^wry$/.test(to))) reject();
        if (from.startsWith("crates/server/") && to.startsWith("crates/runtime/")) reject();
        if (from.startsWith("crates/runtime/") && to.startsWith("crates/server/")) reject();
        if (/^crates\/(foundation|contracts|domain)\//.test(from) && /^crates\/(server|runtime|platform)\//.test(to))
            reject();
        if (from.startsWith("crates/domain/") && /^(sqlx|axum|reqwest|tokio)$/.test(to)) reject();
    }
}
assert.deepEqual(violation, []);
console.log("Checked", graph.packages.length, "Cargo packages");
