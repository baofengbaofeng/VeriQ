// Use the built CLI as an independent client. No administrative credentials go
// into its command line or inherited process environment.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
const run = promisify(execFile);
export async function cli(server, workspace, token, ...args) {
    const bin = process.env.VERIQ_TEST_BIN ?? resolve(process.env.CARGO_TARGET_DIR ?? "target", "debug");
    const path = await mkdtemp(join(tmpdir(), "veriq-cli-test-"));
    try {
        const credential = join(path, "session");
        await writeFile(credential, token, { mode: 0o600 });
        const { stdout } = await run(process.env.VERIQ_CLI ?? join(bin, "veriq"), args, {
            timeout: 15000,
            env: { VERIQ_SERVER: server, VERIQ_WORKSPACE: workspace, VERIQ_EMPLOYEE_TOKEN_FILE: credential },
        });
        return JSON.parse(stdout);
    } finally {
        await rm(path, { recursive: true, force: true });
    }
}
