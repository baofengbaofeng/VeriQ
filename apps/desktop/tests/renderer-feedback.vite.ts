import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
/**
 * The local fixture points the desktop shared entry at production source, pins an independent port and refuses to
 * reuse an existing service, so component acceptance does not connect to the real business platform by mistake.
 */
export default defineConfig({
    plugins: [react()],
    resolve: {
        alias: {
            "@veriq/web/desktop": fileURLToPath(new URL("../../web/src/desktop.ts", import.meta.url)),
            "@veriq/web/adapters": fileURLToPath(new URL("../../web/src/desktop-adapters.ts", import.meta.url)),
            "@veriq/web/control": fileURLToPath(new URL("../../web/src/transport/control.ts", import.meta.url)),
        },
    },
    server: { host: "127.0.0.1", port: 5278, strictPort: true },
});
