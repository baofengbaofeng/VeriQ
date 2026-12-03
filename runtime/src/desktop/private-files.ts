export { privateDirectory, readPrivate, updatePrivate, removePrivate } from "../host/private-files.ts";

/**
 * 在已绑定的原生宿主上检查或退役旧 Cookie 文件，Linux 文件检查继续使用桌面的现有实现。
 */
export async function privateCookieFile(path: string, retire: boolean): Promise<boolean> {
    switch (process.platform) {
        case "darwin": {
            const { darwinNative } = await import("../native/darwin.ts");
            return darwinNative().privateCookieFile(path, retire);
        }
        case "win32": {
            const { windowsNative } = await import("../native/windows.ts");
            return windowsNative().privateCookieFile(path, retire);
        }
        default:
            throw new Error("COOKIE_PLATFORM_UNSUPPORTED");
    }
}
