/**
 * The publish regression defers only the real validation receipt it matches, while the real request is still
 * produced by the server. This barrier waits for the callback and response resources to settle; it neither
 * generates nor modifies any business receipt, and it does not uninstall request handlers owned by other
 * tests.
 */
import type { Page, Route, APIResponse } from "@playwright/test";
import { withCleanup } from "./case-profile-cleanup.js";

/**
 * After the receipt is released, the actual callback must finish before the handler is uninstalled;
 * otherwise a default uninstall automatically continues a still-held request. A callback error is stored
 * first and then delivered once unchanged by the body wait or cleanup, avoiding an unhandled rejection and
 * duplicate reporting of the same error by the body and cleanup.
 */
export async function holdValidationReceipt(page: Pick<Page, "route" | "unroute">, requested: (url: URL) => boolean) {
    let release!: () => void;
    let held!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const holding = new Promise<void>((resolve) => (held = resolve));
    let callback: Promise<void> | undefined;
    let captured = false;
    let closing = false;
    let callbackFailed = false;
    let callbackError: unknown;
    let reported = false;
    const matches = (url: URL) => !captured && !closing && requested(url);
    const throwCallbackError = () => {
        if (callbackFailed && !reported) {
            reported = true;
            throw callbackError;
        }
    };
    const handler = (route: Route) => {
        captured = true;
        callback = (async () => {
            let response: APIResponse | undefined;
            try {
                await withCleanup(
                    async () => {
                        response = await route.fetch();
                        if (response.status() !== 200) throw new Error("Validation receipt upstream failed");
                        held();
                        await gate;
                        if (!route.request().failure()) await route.fulfill({ response });
                    },
                    async () => {
                        await response?.dispose();
                    },
                );
            } catch (error) {
                callbackFailed = true;
                callbackError = error;
            } finally {
                held();
            }
        })();
        return callback;
    };
    await page.route(matches, handler);
    return {
        holding: async () => {
            await holding;
            throwCallbackError();
        },
        release,
        delivered: async () => {
            await callback;
            throwCallbackError();
        },
        close: async () => {
            closing = true;
            release();
            await withCleanup(
                async () => {
                    await callback;
                    throwCallbackError();
                },
                () => page.unroute(matches, handler),
            );
        },
    };
}
