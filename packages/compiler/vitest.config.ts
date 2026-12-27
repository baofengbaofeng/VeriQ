import { defineConfig } from "vitest/config";
export default defineConfig({
    test: {
        coverage: {
            provider: "v8",
            include: ["src/**/*.{ts,mjs}"],
            exclude: ["src/**/*.d.ts", "src/**/*.d.mts"],
            reporter: ["text", "json-summary"],
            thresholds: { lines: 75, statements: 75, functions: 75, branches: 75 },
        },
    },
});
