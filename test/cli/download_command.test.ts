import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { readConfigFile } from "@/cli/config_file";
import { runDownloadCommand } from "@/cli/download_command";
import { installCliDownloadControls } from "@/cli/download_controls";
import { createArchiveDownloader } from "@/core/archive";
import { DownloadController } from "@/core/download/downloader";
import { createLiveDownloader } from "@/core/live";
import ProxyAgentHelper from "@/utils/agent";
import logger from "@/utils/log";

vi.mock("@/core/archive");
vi.mock("@/core/live");
vi.mock("@/cli/config_file");
vi.mock("@/cli/download_controls", () => ({ installCliDownloadControls: vi.fn() }));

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
const originalNoProxy = process.env.NO_PROXY;
const originalExitCode = process.exitCode;

beforeEach(() => {
    delete process.env.NO_PROXY;
    process.exitCode = undefined;
    vi.mocked(controller.download).mockResolvedValue(undefined);
    vi.mocked(readConfigFile).mockReturnValue({});
    vi.mocked(createArchiveDownloader).mockReturnValue(controller);
    vi.mocked(createLiveDownloader).mockReturnValue(controller);
    vi.mocked(installCliDownloadControls).mockReturnValue(dispose);
    vi.spyOn(ProxyAgentHelper, "disableProxy").mockImplementation(() => undefined);
    vi.spyOn(ProxyAgentHelper, "readWindowsSystemProxy").mockResolvedValue(undefined);
    vi.spyOn(ProxyAgentHelper, "readProxyConfigurationFromEnv").mockImplementation(() => undefined);
    vi.spyOn(logger, "enableDebugMode").mockImplementation(() => undefined);
    vi.spyOn(logger, "debug").mockImplementation(() => undefined);
    vi.spyOn(logger, "error").mockImplementation(() => undefined);
});

afterEach(() => {
    if (originalNoProxy === undefined) {
        delete process.env.NO_PROXY;
    } else {
        process.env.NO_PROXY = originalNoProxy;
    }
    process.exitCode = originalExitCode;
});

describe("download command configuration", () => {
    test("applies config-file proxy and debug flags before starting a download", async () => {
        vi.mocked(readConfigFile).mockReturnValue({ noProxy: true, verbose: true, threads: 8 });

        await runDownloadCommand("custom://archive", {});

        expect(ProxyAgentHelper.disableProxy).toHaveBeenCalledTimes(1);
        expect(ProxyAgentHelper.readWindowsSystemProxy).not.toHaveBeenCalled();
        expect(ProxyAgentHelper.readProxyConfigurationFromEnv).not.toHaveBeenCalled();
        expect(logger.enableDebugMode).toHaveBeenCalledTimes(1);
        expect(createArchiveDownloader).toHaveBeenCalledWith(
            "custom://archive",
            expect.objectContaining({ threads: 8 }),
        );
        expect(installCliDownloadControls).toHaveBeenCalledWith(controller, true, false);
        expect(controller.download).toHaveBeenCalledTimes(1);
        expect(dispose).toHaveBeenCalledTimes(1);
    });

    test("explicit false flags override configuration defaults", async () => {
        vi.mocked(readConfigFile).mockReturnValue({ noProxy: true, verbose: true });

        await runDownloadCommand("custom://archive", { noProxy: false, verbose: false });

        expect(ProxyAgentHelper.disableProxy).not.toHaveBeenCalled();
        expect(ProxyAgentHelper.readProxyConfigurationFromEnv).toHaveBeenCalledTimes(1);
        expect(logger.enableDebugMode).not.toHaveBeenCalled();
        expect(installCliDownloadControls).toHaveBeenCalledWith(controller, false, false);
    });

    test("uses merged defaults to select the live downloader", async () => {
        vi.mocked(readConfigFile).mockReturnValue({ live: true, noProxy: true });

        await runDownloadCommand("custom://live", {});

        expect(createLiveDownloader).toHaveBeenCalledTimes(1);
        expect(createArchiveDownloader).not.toHaveBeenCalled();
        expect(installCliDownloadControls).toHaveBeenCalledWith(controller, false, true);
    });

    test("continues with CLI settings when no usable configuration defaults are available", async () => {
        vi.mocked(readConfigFile).mockReturnValue({});

        await runDownloadCommand("custom://archive", { threads: 3, noProxy: true });

        expect(process.exitCode).toBeUndefined();
        expect(logger.error).not.toHaveBeenCalled();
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
        expect(logger.error).not.toHaveBeenCalled();
        expect(dispose).toHaveBeenCalledTimes(1);
    });
});
