/**
 * Desktop origin checks accept only the top-level frame owned by the current window and the fixed document shipped with
 * the package, and window id, frame identity, and URL must all match; the protocol name alone cannot prove the caller
 * has local control permission.
 */
/**
 * Authorization depends on the actual webContents and main frame object identity of the current BrowserWindow, not on
 * a boolean or copyable string provided by the renderer; other windows with the same URL and subframes in the page must
 * not inherit desktop bridge capability.
 * The webContents id excludes another window and a window instance that has been replaced. Frame comparison uses the
 * real object passed by Electron, excluding same-origin subframes. The entry URL must exactly equal the packaged
 * index.html, with no path-prefix matching.
 * After the same window navigates to another page, it is rejected even if an old preload reference remains. This
 * function does not depend on user roles because the window identity check precedes subsequent business permission
 * checks. The preload script only narrows visible capability and cannot replace main-process re-verification of the
 * sender. Callers must not fill the current window context with an id, frame, or URL provided by the renderer.
 */
export function authorizeSender(
    actual: { id: number; frame: unknown; url: string },
    expected: { id: number; frame: unknown },
): void {
    if (actual.id !== expected.id || actual.frame !== expected.frame || actual.url !== "veriq://app/index.html")
        throw new Error("IPC_SENDER_DENIED");
}
