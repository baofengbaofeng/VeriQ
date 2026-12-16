import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * The development GUI reuses the original producer of the existing Linux guardian, while the official native material
 * for Mac and Windows is provided by the standalone Runtime production entry. Process supervision is not reimplemented
 * in the desktop build, and the C compilation script that explicitly refuses that platform is not invoked on non-Linux
 * hosts.
 */
if (process.platform === "linux") {
    execFileSync(
        process.execPath,
        [fileURLToPath(new URL("../../../runtime/scripts/build-launcher.mjs", import.meta.url))],
        { stdio: "inherit" },
    );
}
