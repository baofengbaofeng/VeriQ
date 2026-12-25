import { attachmentAssets } from "./attachment-assets";
import tailwind from "@tailwindcss/vite";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { guideAssets } from "./guide-assets";
import { traceViewerAssets } from "./trace-viewer-assets";
const controlOrigin = "http://127.0.0.1:" + (process.env.VERIQ_TEST_API_PORT ?? "8888");
// Development forwards the browser origin and cookies to the Rust API. Set VERIQ_ORIGIN on the server
// to the browser origin. Keep service configuration and credentials out of the compiled application.
export default defineConfig({
    plugins: [attachmentAssets(), react(), tailwind(), guideAssets(), traceViewerAssets()],
    cacheDir: process.env.VERIQ_TEST_VITE_CACHE,
    // Excel parsing still loads on demand; the development service prebundles dependencies early so the first
    // preview does not trigger an automatic reload and lose an unsaved dataset draft.
    optimizeDeps: { include: ["fflate", "read-excel-file/browser"] },
    // A separate directory lets the classic script that reads preferences before first paint ship only with
    // the Web pages, while the desktop shared library keeps using its own build entry and assets.
    publicDir: "public-web",
    // Vite records the module graph. The release builder inventories the complete web directory,
    // including public files and workers that are outside that graph.
    build: { manifest: true },
    server: {
        host: "127.0.0.1",
        // An isolated Playwright server runs a fixed checkout. A reconnect of the development
        // socket must not reload the editor between a validation receipt and publication.
        hmr: process.env.VERIQ_TEST_WEB_PORT ? false : undefined,
        // Match the published HTML response so the first session request can include full versions.
        headers: { "Accept-CH": "Sec-CH-UA-Full-Version-List, Sec-CH-UA-Platform-Version" },
        // The fixed port matches the existing browser origin configuration and fails explicitly when the port is
        // occupied, avoiding automatic drift that makes Cookie and Origin checks look like random failures;
        // developers changing the port must also change the server VERIQ_ORIGIN.
        // A strict port neither modifies the API target nor enables cross-origin permissions.
        port: 5173,
        strictPort: true,
        // The browser keeps requesting APIs and event streams from its own origin; the proxy rewrites neither
        // Origin nor Cookie and adds no permissive CORS. Authentication differences between employee Cookies and
        // restricted native-device entries are decided entirely by existing handlers. Default HTTP streaming
        // forwarding preserves SSE; current subscriptions need no separate WebSocket service. The /internal proxy
        // only provides reachability and does not imply granting its device or service token permissions.
        proxy: {
            "^/component-preview/data(?:\\?|$)": controlOrigin,
            "/api": controlOrigin,
            "/internal": controlOrigin,
        },
    },
});
