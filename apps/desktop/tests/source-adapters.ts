import { registerHooks } from "node:module";

// Unit runs precede the desktop bundle. Resolve the public adapter entry
// to its TypeScript source for this test process only, keeping one transport.
export function useSourceAdapters() {
    return registerHooks({
        resolve(specifier, context, next) {
            if (specifier === "@veriq/web/adapters")
                return { url: new URL("../../web/src/desktop-adapters.ts", import.meta.url).href, shortCircuit: true };
            if (specifier === "@veriq/web/control")
                return { url: new URL("../../web/src/transport/control.ts", import.meta.url).href, shortCircuit: true };
            return next(specifier, context);
        },
    });
}
