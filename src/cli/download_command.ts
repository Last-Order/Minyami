import { createArchiveDownloader } from "@/core/archive";
import { DownloadController } from "@/core/download/downloader";
import { createLiveDownloader } from "@/core/live";
import { resolveDefaultProxy } from "@/utils/agent";
import logger, { createConsoleLogger, runWithLogger } from "@/utils/log";
import { CliOptions } from "./arguments";
import { readConfigFile } from "./config_file";
import { installCliDownloadControls } from "./download_controls";
import { createCliDownloadConfiguration, mergeCliOptions } from "./download_options";

/** Runs one download command while keeping process policy outside the reusable downloader. */
export async function runDownloadCommand(sourcePath: string, commandOptions: CliOptions): Promise<void> {
    // Apply process policy only after defaults and explicit CLI overrides have been merged.
    const fileOptions = readConfigFile();
    const options = mergeCliOptions(commandOptions, fileOptions);
    const verbose = Boolean(options.verbose);
    const commandLogger = createConsoleLogger({ debug: verbose });

    return runWithLogger(commandLogger, async () => {
        if (Object.keys(fileOptions).length > 0) {
            logger.debug("Loaded configuration file defaults.");
        }

        let downloader: DownloadController;
        let dispose: () => void;
        try {
            const defaultProxy = options.proxy || options.noProxy ? undefined : await resolveDefaultProxy();
            const config = createCliDownloadConfiguration(options, { defaultProxy });
            downloader = config.live
                ? createLiveDownloader(sourcePath, config.downloader)
                : createArchiveDownloader(sourcePath, { ...config.downloader, slice: config.slice });
            dispose = installCliDownloadControls(downloader, verbose, config.live);
        } catch (error) {
            logger.error("Unable to initialize download.", error);
            process.exitCode = 1;
            return;
        }

        try {
            await downloader.download();
        } catch {
            // The session already reported runtime failures; initialization failures are handled above.
            process.exitCode = 1;
        } finally {
            dispose();
        }
    });
}
