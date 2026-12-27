import { registerHooks } from "node:module";
import { after, type TestContext } from "node:test";
import type { DesktopBridge } from "../src/shared/bridge";
import { useSourceAdapters as registerSourceAdapters } from "./source-adapters";

// Each Node test file owns its window. Keep the real Tauri JS client, operation catalog
// and Web control converters, replacing only the native invoke target and the React mount.
const host = {
    async invoke(name: string, _args: Record<string, unknown>): Promise<unknown> {
        throw new Error(`Unexpected native call ${name}`);
    },
};
Object.defineProperty(globalThis, "window", { configurable: true, value: { __TAURI_INTERNALS__: host } });
after(() => {
    Reflect.deleteProperty(globalThis, "window");
});

const entry = new URL("../src/renderer/ipc/tauri.ts", import.meta.url);
const sources = registerSourceAdapters();
const mount = registerHooks({
    resolve(specifier, context, next) {
        if (specifier === "../src" && context.parentURL === entry.href) {
            return { url: "data:text/javascript,export{}", shortCircuit: true };
        }
        return next(specifier, context);
    },
});
try {
    await import("../src/renderer/ipc/tauri");
} finally {
    mount.deregister();
    sources.deregister();
}

export const bridge: DesktopBridge = window.veriq;

/**
 * Record the full native call before returning a response, including rejected requests.
 */
export function nativeCalls(t: TestContext, respond: typeof host.invoke = async () => undefined) {
    const calls: { name: string; args: Record<string, unknown> }[] = [];
    t.mock.method(host, "invoke", async (name: string, args: Record<string, unknown>) => {
        calls.push({ name, args });
        return respond(name, args);
    });
    return calls;
}
