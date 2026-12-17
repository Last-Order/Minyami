import { DownloadController } from "@/core/download/downloader";
import { bindExecutionContext } from "@/utils/context";
import logger from "@/utils/log";
import { installCliDownloadProgress } from "./download_progress";

const VERBOSE_SNAPSHOT_INTERVAL_MS = 3000;

/** Installs process-facing progress and signal controls around one CLI download. */
export function installCliDownloadControls(
    downloader: DownloadController,
    verbose: boolean,
    live: boolean,
): () => void {
    const disposeProgress = installCliDownloadProgress(downloader, live);

    const reportVerboseSnapshot = bindExecutionContext(() => {
        const snapshot = downloader.getSnapshot();
        logger.debug(
            [
                `Waiting tasks: ${snapshot.pendingTaskCount}`,
                `completed chunks: ${snapshot.completedChunkCount}`,
                `successful chunks: ${snapshot.successfulChunkCount}`,
                `dropped chunks: ${snapshot.droppedChunkCount}`,
                `total discovered chunks: ${snapshot.totalChunkCount}`,
            ].join(", "),
        );
    });
    const verboseTimer = verbose ? setInterval(reportVerboseSnapshot, VERBOSE_SNAPSHOT_INTERVAL_MS) : undefined;

    let sigintCount = 0;
    const onSigint = bindExecutionContext(() => {
        sigintCount++;
        if (sigintCount === 1) {
            logger.info("Ctrl+C pressed, waiting for known tasks to finish.");
            downloader.stop();
            return;
        }
        downloader.abort();
    });
    // Live downloads intercept SIGINT so the first Ctrl+C drains known tasks instead of aborting immediately.
    if (live) {
        process.on("SIGINT", onSigint);
    }

    return () => {
        // Release process-level handles before terminal teardown so cleanup failures cannot leak them.
        if (verboseTimer) {
            clearInterval(verboseTimer);
        }
        process.off("SIGINT", onSigint);
        disposeProgress();
    };
}
