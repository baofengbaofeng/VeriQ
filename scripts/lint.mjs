// Report every language's diagnostics in a single invocation. Run serially
// so both Rust workspaces can reuse dependencies on constrained CI machines.
import { spawnSync } from "node:child_process";

for (const [program, ...parameters] of [
    ["cargo", "clippy", "--locked", "--workspace", "--all-targets"],
    ["cargo", "clippy", "--locked", "--manifest-path", "apps/desktop/src-tauri/Cargo.toml", "--all-targets"],
    ["biome", "lint", "--diagnostic-level=error", "apps/desktop/src", "apps/web/src", "packages"],
]) {
    const args = program === "cargo" ? [...parameters, "--", "-D", "warnings"] : parameters;
    const result = spawnSync(program, args, { stdio: "inherit", shell: process.platform === "win32" });
    if (result.error) console.error(result.error.message);
    if (result.status !== 0) process.exitCode = 1;
}
