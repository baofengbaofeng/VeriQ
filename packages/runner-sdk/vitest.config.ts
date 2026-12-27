import { defineConfig } from "vitest/config";
export default defineConfig({
    test: {
        // The managed entry registers Node loader hooks and uses import.meta.resolve.
        // Load that one module natively, while retaining it in the V8 inventory.
        server: { deps: { external: [/[/\\]runner-sdk[/\\]src[/\\]managed\.mjs$/] } },
        testTimeout: 15000,
        hookTimeout: 15000,
        coverage: {
            provider: "v8",
            include: ["src/**/*.{ts,mjs}"],
            exclude: ["src/**/*.d.ts", "src/**/*.d.mts"],
            reporter: ["text", "json-summary"],
            thresholds: { lines: 75 },
        },
    },
});
