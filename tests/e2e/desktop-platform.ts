import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const port = Number(process.env.VERIQ_TEST_API_PORT ?? "8888");
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("INVALID_TEST_API_PORT");
export const desktopApiOrigin = `http://127.0.0.1:${port}`;

/**
 * 独立端口必须在 Electron 首次恢复会话前写入本轮自建档案，避免短暂访问默认开发平台；未覆盖端口时沿用原始默认行为。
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
