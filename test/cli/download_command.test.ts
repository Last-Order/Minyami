import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { readConfigFile } from "@/cli/config_file";
import { runDownloadCommand } from "@/cli/download_command";
import { installCliDownloadControls } from "@/cli/download_controls";
import { createArchiveDownloader } from "@/core/archive";
import { DownloadController } from "@/core/download/downloader";
import { createLiveDownloader } from "@/core/live";
import { resolveDefaultProxy } from "@/utils/agent";
import { createConsoleLogger, getLogger, Logger } from "@/utils/log";

vi.mock("@/core/archive");
vi.mock("@/core/live");
vi.mock("@/cli/config_file");
vi.mock("@/cli/download_controls", () => ({ installCliDownloadControls: vi.fn() }));
vi.mock("@/utils/agent", () => ({ resolveDefaultProxy: vi.fn() }));
vi.mock("@/utils/log", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/utils/log")>();
    return {
        ...actual,
        createConsoleLogger: vi.fn(),
    };
});

const controller: DownloadController = {
    download: vi.fn<DownloadController["download"]>(),
    stop: vi.fn<DownloadController["stop"]>(),
    abort: vi.fn<DownloadController["abort"]>(),
    getSnapshot: vi.fn<DownloadController["getSnapshot"]>(),
    on() {
        return controller;
    },
    once() {
        return controller;
    },
    off() {
        return controller;
    },
};
const dispose = vi.fn<() => void>();
const originalExitCode = process.exitCode;
let createdLogger: Logger;

beforeEach(() => {
    process.exitCode = undefined;
    createdLogger = {
        debug: vi.fn(),
        info: vi.fn(),
        warning: vi.fn(),
        error: vi.fn(),
    };
    vi.mocked(createConsoleLogger).mockReturnValue(createdLogger);
    vi.mocked(resolveDefaultProxy).mockResolvedValue(undefined);
    vi.mocked(controller.download).mockResolvedValue(undefined);
    vi.mocked(readConfigFile).mockReturnValue({});
    vi.mocked(createArchiveDownloader).mockImplementation(() => {
        expect(getLogger()).toBe(createdLogger);
        return controller;
    });
    vi.mocked(createLiveDownloader).mockImplementation(() => {
        expect(getLogger()).toBe(createdLogger);
        return controller;
    });
    vi.mocked(installCliDownloadControls).mockImplementation(() => {
        expect(getLogger()).toBe(createdLogger);
        return dispose;
    });
});

afterEach(() => {
    process.exitCode = originalExitCode;
});

describe("download command configuration", () => {
    test("applies config-file proxy and debug flags before starting a download", async () => {
        vi.mocked(readConfigFile).mockReturnValue({ noProxy: true, verbose: true, threads: 8 });

        await runDownloadCommand("custom://archive", {});

        expect(resolveDefaultProxy).not.toHaveBeenCalled();
        expect(createConsoleLogger).toHaveBeenLastCalledWith({ debug: true });
        expect(createArchiveDownloader).toHaveBeenCalledWith(
            "custom://archive",
            expect.objectContaining({ threads: 8, proxy: undefined }),
        );
        expect(installCliDownloadControls).toHaveBeenCalledWith(controller, true, false);
        expect(controller.download).toHaveBeenCalledTimes(1);
        expect(dispose).toHaveBeenCalledTimes(1);
    });

    test("explicit false flags override configuration defaults and forward resolved default proxy", async () => {
        vi.mocked(readConfigFile).mockReturnValue({ noProxy: true, verbose: true });
        vi.mocked(resolveDefaultProxy).mockResolvedValue("http://127.0.0.1:8080");

        await runDownloadCommand("custom://archive", { noProxy: false, verbose: false });

        expect(resolveDefaultProxy).toHaveBeenCalledTimes(1);
        expect(createConsoleLogger).toHaveBeenLastCalledWith({ debug: false });
        expect(createArchiveDownloader).toHaveBeenCalledWith(
            "custom://archive",
            expect.objectContaining({ proxy: "http://127.0.0.1:8080" }),
        );
        expect(installCliDownloadControls).toHaveBeenCalledWith(controller, false, false);
    });

    test("skips default proxy resolution when an explicit proxy is provided", async () => {
        await runDownloadCommand("custom://archive", { proxy: "socks5://127.0.0.1:1080" });

        expect(resolveDefaultProxy).not.toHaveBeenCalled();
        expect(createArchiveDownloader).toHaveBeenCalledWith(
            "custom://archive",
            expect.objectContaining({ proxy: "socks5://127.0.0.1:1080" }),
        );
    });

    test("uses merged defaults to select the live downloader", async () => {
        vi.mocked(readConfigFile).mockReturnValue({ live: true, noProxy: true });

        await runDownloadCommand("custom://live", {});

        expect(createLiveDownloader).toHaveBeenCalledWith("custom://live", expect.any(Object));
        expect(createArchiveDownloader).not.toHaveBeenCalled();
        expect(installCliDownloadControls).toHaveBeenCalledWith(controller, false, true);
    });

    test("continues with CLI settings when no usable configuration defaults are available", async () => {
        vi.mocked(readConfigFile).mockReturnValue({});

        await runDownloadCommand("custom://archive", { threads: 3, noProxy: true });

        expect(process.exitCode).toBeUndefined();
        expect(createdLogger.error).not.toHaveBeenCalled();
        expect(createArchiveDownloader).toHaveBeenCalledWith(
            "custom://archive",
            expect.objectContaining({ threads: 3 }),
        );
        expect(controller.download).toHaveBeenCalledTimes(1);
        expect(dispose).toHaveBeenCalledTimes(1);
    });

    test("still disposes controls after a runtime failure without reporting it twice", async () => {
        vi.mocked(controller.download).mockRejectedValue(new Error("session already reported this"));

        await runDownloadCommand("custom://archive", {});

        expect(process.exitCode).toBe(1);
        expect(createdLogger.error).not.toHaveBeenCalled();
        expect(dispose).toHaveBeenCalledTimes(1);
    });
});
