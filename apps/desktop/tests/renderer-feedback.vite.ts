import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
/**
 * 本地夹具将桌面共享入口定向到生产源码，固定独立端口并拒绝复用已有服务，防止组件验收误连真实业务平台。
 */
export default defineConfig({
    plugins: [react()],
    resolve: { alias: { "@veriq/web/desktop": fileURLToPath(new URL("../../web/src/desktop.ts", import.meta.url)) } },
    server: { host: "127.0.0.1", port: 5278, strictPort: true },
});
