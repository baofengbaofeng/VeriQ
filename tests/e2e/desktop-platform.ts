import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const port = Number(process.env.VERIQ_TEST_API_PORT ?? "8888");
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("INVALID_TEST_API_PORT");
export const desktopApiOrigin = `http://127.0.0.1:${port}`;

/**
 * An independent port must be written into this round's self-created profile before Electron first restores a session.
 *
 * This avoids briefly reaching the default development platform; without a port override, the original default
 * behavior is kept.
 */
export async function desktopTestProfile(prefix: string): Promise<string> {
    const profile = await realpath(await mkdtemp(prefix));
    if (process.env.VERIQ_TEST_API_PORT !== undefined)
        await writeFile(
            resolve(profile, "desktop-settings.json"),
            JSON.stringify({ origin: desktopApiOrigin, proxy: "" }),
            { mode: 0o600, flag: "wx" },
        );
    return profile;
}
