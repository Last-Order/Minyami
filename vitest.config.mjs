import path from "node:path";
import { coverageConfigDefaults, defineConfig } from "vitest/config";

export default defineConfig({
    resolve: {
        alias: {
            "@/": `${path.resolve(import.meta.dirname, "src")}/`,
        },
    },
    test: {
        environment: "node",
        testTimeout: 10000,
        hookTimeout: 10000,
        clearMocks: true,
        restoreMocks: true,
        coverage: {
            provider: "v8",
            reportsDirectory: "coverage",
            reporter: ["clover", "json", "lcov", "text"],
            include: ["src/**/*.ts"],
            exclude: [...coverageConfigDefaults.exclude, "src/index.ts"],
        },
        include: ["test/**/*.test.ts"],
    },
});
