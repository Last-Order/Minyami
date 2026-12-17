import * as path from "path";
import { describe, expect, test, vi } from "vitest";
import { normalizeDownloaderConfig } from "@/core/download/config";
import { Logger, runWithLogger } from "@/utils/log";

describe("download configuration", () => {
    test("uses the current working directory as the default temporary base path", () => {
        expect(normalizeDownloaderConfig().tempPath).toBe(path.resolve("."));
    });

    test("removes recognized video extensions from the output basename", () => {
        for (const extension of ["ts", "mkv", "mp4", "webm", "mov", "avi", "m2ts"]) {
            expect(normalizeDownloaderConfig({ output: `./episode.final.${extension}` }).outputBasePath).toBe(
                path.join(".", "episode.final"),
            );
        }
    });

    test("preserves unknown suffixes and defaults to an extensionless basename", () => {
        expect(normalizeDownloaderConfig({ output: "./episode.release" }).outputBasePath).toBe("./episode.release");
        expect(normalizeDownloaderConfig().outputBasePath).toBe("./output");
    });

    test("matches recognized video extensions case-insensitively", () => {
        expect(normalizeDownloaderConfig({ output: "./episode.MP4" }).outputBasePath).toBe("episode");
    });

    test("normalizes source and task attempt policies independently", () => {
        expect(normalizeDownloaderConfig({ sourceRequestAttempts: 2, taskAttempts: 3 })).toMatchObject({
            sourceRequestAttempts: 2,
            taskAttempts: 3,
        });
        expect(normalizeDownloaderConfig()).toMatchObject({
            sourceRequestAttempts: 5,
            taskAttempts: 5,
        });
    });

    test.each([
        [{ threads: 0 }, "thread count"],
        [{ sourceRequestAttempts: 0 }, "Source request attempt count"],
        [{ taskAttempts: 0 }, "Task attempt count"],
    ] as const)("rejects invalid execution policy %j", (config, message) => {
        expect(() => normalizeDownloaderConfig(config)).toThrow(message);
    });

    test("warns when keepEncryptedChunks is enabled without keepTemporaryFiles or noMerge", () => {
        const createRecorder = () => {
            const info = vi.fn();
            const warning = vi.fn();
            const logger: Logger = { debug: vi.fn(), info, warning, error: vi.fn() };
            return { logger, info, warning };
        };

        const bareEncrypted = createRecorder();
        runWithLogger(bareEncrypted.logger, () => normalizeDownloaderConfig({ keepEncryptedChunks: true }));
        expect(bareEncrypted.info).toHaveBeenCalledWith("Encrypted chunks will not be deleted automatically.");
        expect(bareEncrypted.warning).toHaveBeenCalledWith(
            "keepEncryptedChunks should be used with keepTemporaryFiles or noMerge.",
        );

        const keptEncrypted = createRecorder();
        runWithLogger(keptEncrypted.logger, () =>
            normalizeDownloaderConfig({ keepEncryptedChunks: true, keepTemporaryFiles: true }),
        );
        expect(keptEncrypted.warning).not.toHaveBeenCalledWith(
            "keepEncryptedChunks should be used with keepTemporaryFiles or noMerge.",
        );

        const unmergedEncrypted = createRecorder();
        runWithLogger(unmergedEncrypted.logger, () =>
            normalizeDownloaderConfig({ keepEncryptedChunks: true, noMerge: true }),
        );
        expect(unmergedEncrypted.warning).not.toHaveBeenCalledWith(
            "keepEncryptedChunks should be used with keepTemporaryFiles or noMerge.",
        );
    });
});
