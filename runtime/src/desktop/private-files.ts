export { privateDirectory, readPrivate, updatePrivate, removePrivate } from "../host/private-files.ts";

/**
 * Checks or retires legacy cookie files on the bound native host; the Linux file check continues to use the desktop's
 * existing implementation.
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
