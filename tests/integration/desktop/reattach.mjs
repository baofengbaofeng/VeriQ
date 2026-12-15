// Linux Tauri log-probe binary only. Test the public renderer bridge, kill
// the actual host after its first live snapshot, then reopen the same profile.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";

export async function reattach({ host, root, profile, origin, employee, scope, expected }) {
    const file = join(root, "employee");
    await writeFile(file, employee, { mode: 0o600 });
    for (const mode of ["kill", "reopen"]) {
        const env = {
            ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("VERIQ_"))),
            HOME: root,
            XDG_DATA_HOME: join(root, "data"),
            XDG_CACHE_HOME: join(root, "cache"),
            XDG_CONFIG_HOME: join(root, "config"),
            VERIQ_ORIGIN: origin,
            VERIQ_LOG_PROBE: "1",
            VERIQ_REATTACH_PROBE: mode,
            VERIQ_EMPLOYEE_TOKEN_FILE: file,
            VERIQ_DEVICE: scope.device,
            VERIQ_WORKSPACE: scope.workspace,
            VERIQ_USER: scope.user,
            VERIQ_PROFILE: profile,
        };
        const ui = spawn(host, ["--ignored", "--exact", "log_probe::native_console", "--nocapture"], {
            env,
            stdio: ["ignore", "pipe", "ignore"],
            timeout: 35000,
            killSignal: "SIGKILL",
        });
        const done = once(ui, "exit");
        try {
            let snapshot;
            for await (const line of createInterface({ input: ui.stdout })) {
                if (!line.startsWith("RENDERER ")) continue;
                snapshot = JSON.parse(line.slice(9));
                if (mode === "kill") assert.ok(ui.kill("SIGKILL"));
                break;
            }
            const [code, signal] = await done;
            assert.deepEqual([code, signal], mode === "kill" ? [null, "SIGKILL"] : [0, null]);
            assert.deepEqual(snapshot, expected);
        } finally {
            if (ui.exitCode == null && !ui.signalCode) ui.kill("SIGKILL");
            await done;
        }
    }
}
