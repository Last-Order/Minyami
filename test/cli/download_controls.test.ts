import { afterEach, describe, expect, test, vi, type Mocked } from "vitest";
import { installCliDownloadControls } from "@/cli/download_controls";
import { installCliDownloadProgress } from "@/cli/download_progress";
import { DownloadController } from "@/core/download/downloader";
import { Logger, runWithLogger } from "@/utils/log";

vi.mock("@/cli/download_progress", () => ({ installCliDownloadProgress: vi.fn(() => () => undefined) }));

function createMockLogger(): Logger {
    return {
        debug: vi.fn(),
        info: vi.fn(),
        warning: vi.fn(),
        error: vi.fn(),
    };
}

afterEach(() => {
    vi.useRealTimers();
});

describe("CLI download controls", () => {
    test("gracefully stops on the first SIGINT and aborts on the second", () => {
        const downloader = createController();
        const logger = createMockLogger();
        const previousListeners = new Set(process.listeners("SIGINT"));
        const dispose = runWithLogger(logger, () => installCliDownloadControls(downloader, false, true));
        const listener = process.listeners("SIGINT").find((candidate) => !previousListeners.has(candidate));

        try {
            expect(listener).toBeDefined();
            listener?.("SIGINT");
            expect(downloader.stop).toHaveBeenCalledTimes(1);
            expect(downloader.abort).not.toHaveBeenCalled();
            expect(logger.info).toHaveBeenCalledWith("Ctrl+C pressed, waiting for known tasks to finish.");

            listener?.("SIGINT");
            expect(downloader.abort).toHaveBeenCalledTimes(1);
        } finally {
            dispose();
        }

        expect(process.listeners("SIGINT")).not.toContain(listener);
    });

    test("reports snapshots while verbose mode is active and clears the timer", () => {
        vi.useFakeTimers();
        const downloader = createController();
        const logger = createMockLogger();
        const dispose = runWithLogger(logger, () => installCliDownloadControls(downloader, true, false));

        vi.advanceTimersByTime(3000);
        expect(downloader.getSnapshot).toHaveBeenCalledTimes(1);
        expect(logger.debug).toHaveBeenCalledWith(
            "Waiting tasks: 2, completed chunks: 3, successful chunks: 2, dropped chunks: 1, total discovered chunks: 5",
        );

        dispose();
        vi.advanceTimersByTime(3000);
        expect(downloader.getSnapshot).toHaveBeenCalledTimes(1);
    });

    test("releases process controls even when terminal cleanup throws", () => {
        vi.useFakeTimers();
        const downloader = createController();
        const previousListeners = process.listeners("SIGINT");
        const error = new Error("terminal cleanup failed");
        vi.mocked(installCliDownloadProgress).mockReturnValueOnce(() => {
            throw error;
        });
        const dispose = installCliDownloadControls(downloader, true, true);

        expect(() => dispose()).toThrow(error);
        expect(process.listeners("SIGINT")).toEqual(previousListeners);
        expect(vi.getTimerCount()).toBe(0);
        vi.advanceTimersByTime(3000);
        expect(downloader.getSnapshot).not.toHaveBeenCalled();
    });
});

function createController(): Mocked<DownloadController> {
    return {
        download: vi.fn<DownloadController["download"]>(),
        stop: vi.fn<DownloadController["stop"]>(),
        abort: vi.fn<DownloadController["abort"]>(),
        getSnapshot: vi.fn<DownloadController["getSnapshot"]>().mockReturnValue({
            status: "downloading",
            sourcePath: "source.m3u8",
            tempPath: ".",
            outputBasePath: "output",
            outputPaths: [],
            artifacts: [],
            tracks: [],
            startedAt: 0,
            completedChunkCount: 3,
            successfulChunkCount: 2,
            droppedChunkCount: 1,
            successfulDuration: 0,
            runningTaskCount: 1,
            pendingTaskCount: 2,
            totalChunkCount: 5,
            isEnd: false,
        }),
        on: vi.fn<DownloadController["on"]>(),
        once: vi.fn<DownloadController["once"]>(),
        off: vi.fn<DownloadController["off"]>(),
    };
}
