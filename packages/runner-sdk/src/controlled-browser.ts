/**
 * Generated cases connect to the existing browser during the public worker fixture phase, so control endpoint
 * failures occur before test-level artifact API listeners are installed;
 * connection errors are rethrown as fixed errors from an SDK module with no secret literals, preserving the original
 * Browser identity, options, and Playwright's own context and close ownership.
 */
import { test as baseTest, type BrowserType } from "@playwright/test";

type ConnectObject = Parameters<BrowserType["connect"]>[0];
type ConnectOptions = Omit<ConnectObject, "wsEndpoint">;

/**
 * The guard wraps only the public connect of the same BrowserType and preserves both overloads, the receiver, and the
 * argument object as called; on finish it restores the exact own property descriptor or inheritance relationship,
 * ownership conflicts fail explicitly, and the original error's cause, dynamic text, and extra fields are never
 * copied into the new exception.
 */
export function protectBrowserConnection(browserType: BrowserType): () => void {
    const descriptor = Object.getOwnPropertyDescriptor(browserType, "connect"),
        original = browserType.connect;
    function guarded(this: BrowserType, endpoint: string, options?: ConnectOptions): ReturnType<BrowserType["connect"]>;
    function guarded(this: BrowserType, options: ConnectObject): ReturnType<BrowserType["connect"]>;
    async function guarded(this: BrowserType, ...args: unknown[]): ReturnType<BrowserType["connect"]> {
        try {
            return await Reflect.apply(original, this, args);
        } catch {
            throw new Error("VERIQ_BROWSER_CONNECTION_FAILED");
        }
    }
    Object.defineProperty(browserType, "connect", {
        value: guarded,
        configurable: true,
        writable: true,
        enumerable: descriptor?.enumerable ?? false,
    });
    let restored = false;
    return () => {
        if (restored) return;
        if (browserType.connect !== guarded) throw new Error("VERIQ_BROWSER_GUARD_RESTORE_CONFLICT");
        if (descriptor) Object.defineProperty(browserType, "connect", descriptor);
        else if (!Reflect.deleteProperty(browserType, "connect")) throw new Error("VERIQ_BROWSER_GUARD_RESTORE_FAILED");
        restored = true;
    };
}

/**
 * Only registerCase uses this internal extended test; the worker auto fixture explicitly depends on the original
 * built-in browser, establishing its original connect or launch before entering test-level artifacts; the original
 * browser's use, close, page authentication, tracing, and retry flows are all retained by Playwright, and this module
 * creates no replacement Browser or results.
 */
const connectedBrowserTest = baseTest.extend<Record<never, never>, { veriqControlledBrowserReady: undefined }>({
    playwright: [
        async ({ playwright, browserName }, use) => {
            const restore = protectBrowserConnection(playwright[browserName]);
            try {
                await use(playwright);
            } finally {
                restore();
            }
        },
        { scope: "worker" },
    ],
    veriqControlledBrowserReady: [
        async ({ browser }, use) => {
            void browser;
            await use(undefined);
        },
        { scope: "worker", auto: true },
    ],
});

/**
 * The auto-collection fixture in Playwright 1.65 writes error context directly on failure even when all reporters and
 * Trace are disabled;
 * protected tasks replace this collection fixture before registering cases, explicitly using the frozen public Context
 * options, while Playwright still runs tests and records real failures.
 */
export const controlledBrowserTest =
    process.env.VERIQ_DATASET_PROTECTED === "1"
        ? connectedBrowserTest.extend<{ _setupArtifacts: undefined }>({
              // biome-ignore lint/correctness/noEmptyPattern: Playwright reads fixture deps by object destructuring.
              _setupArtifacts: async ({}, use) => {
                  await use(undefined);
              },
              context: async ({ browser, locale, timezoneId }, use) => {
                  const context = await browser.newContext({
                      acceptDownloads: false,
                      serviceWorkers: "block",
                      ...(locale ? { locale } : {}),
                      ...(timezoneId ? { timezoneId } : {}),
                  });
                  try {
                      await use(context);
                  } finally {
                      await context.close();
                  }
              },
          })
        : connectedBrowserTest;
