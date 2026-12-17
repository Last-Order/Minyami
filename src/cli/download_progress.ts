import { Instance, render, Text } from "ink";
import { createElement } from "react";
import { ChunkDownloadedInfo } from "@/core/download/controller";
import { DownloadController } from "@/core/download/downloader";
import { bindExecutionContext } from "@/utils/context";
import logger from "@/utils/log";
import { renderDownloadProgress } from "./download_progress_view";

const REFRESH_INTERVAL_MS = 200;

/** Owns only terminal resources; snapshots remain the session's authoritative progress state. */
export function installCliDownloadProgress(downloader: DownloadController, live: boolean): () => void {
    // Both streams must share an interactive terminal so warnings cannot race redirected progress output.
    if (!process.stdout.isTTY || !process.stderr.isTTY || process.env.TERM === "dumb") {
        let disposed = false;
        const onChunkDownloaded = bindExecutionContext((info: ChunkDownloadedInfo) => {
            const bytesPerSecond = info.currentBytesPerSecond ?? downloader.getSnapshot().currentBytesPerSecond ?? 0;
            const bandwidth = `${((bytesPerSecond * 8) / 1_000_000).toFixed(2)} Mbps`;
            if (live) {
                logger.info(
                    `Processing ${info.taskName} finished. (Completed: ${info.completedChunkCount} / ${info.totalChunkCount} discovered | Successful: ${info.successfulChunkCount} | Dropped: ${info.droppedChunkCount} | Current Speed: ${bandwidth})`,
                );
                return;
            }
            const percentage =
                info.totalChunkCount === 0
                    ? "100.00"
                    : ((info.completedChunkCount / info.totalChunkCount) * 100).toFixed(2);
            logger.info(
                `Processing ${info.taskName} finished. (Completed: ${info.completedChunkCount} / ${info.totalChunkCount} or ${percentage}% | Successful: ${info.successfulChunkCount} | Dropped: ${info.droppedChunkCount} | Current Speed: ${bandwidth} | Completion ETA: ${info.completionEta})`,
            );
        });
        downloader.on("chunk-downloaded", onChunkDownloaded);
        return () => {
            if (!disposed) {
                disposed = true;
                downloader.off("chunk-downloaded", onChunkDownloaded);
            }
        };
    }

    const terminal = process.stdout;
    let instance: Instance | undefined;
    let previousFrame = "";
    let timer: ReturnType<typeof setInterval> | undefined;
    let disposed = false;

    const frame = () =>
        renderDownloadProgress(downloader.getSnapshot(), live, terminal.columns || 80, terminal.rows || 24).join("\n");
    const view = (text: string) => createElement(Text, { wrap: "truncate-end" }, text);
    const refresh = () => {
        if (!instance) {
            return;
        }
        const nextFrame = frame();
        if (nextFrame !== previousFrame) {
            instance.rerender(view(nextFrame));
            previousFrame = nextFrame;
        }
    };
    const start = () => {
        if (disposed || instance) {
            return;
        }
        // `parsed` follows interactive stream selection, which owns the terminal during preparation.
        previousFrame = frame();
        instance = render(view(previousFrame), {
            stdout: terminal,
            stderr: process.stderr,
            incrementalRendering: true,
            maxFps: 1000 / REFRESH_INTERVAL_MS,
            patchConsole: true,
            // Process signals remain owned by the CLI; a passive dashboard must not enable raw input.
            exitOnCtrlC: false,
            interactive: true,
        });
        // Polling coalesces fast chunk completions and lets speed decay while no chunks complete.
        timer = setInterval(refresh, REFRESH_INTERVAL_MS);
        timer.unref();
        terminal.on("resize", refresh);
    };
    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        if (timer) {
            clearInterval(timer);
        }
        terminal.off("resize", refresh);
        downloader.off("parsed", start);
        downloader.off("downloaded", dispose);
        downloader.off("finished", dispose);
        downloader.off("critical-error", dispose);
        if (instance) {
            try {
                // Replace pending frames as well, so Ink's final flush cannot restore the dashboard on exit.
                instance.rerender(null);
            } finally {
                // Ink flushes the empty view, restores console output and releases its terminal resources.
                instance.unmount();
            }
        }
    };
    downloader.on("parsed", start);
    // Task progress ends before output merging and muxing begin.
    downloader.on("downloaded", dispose);
    downloader.on("finished", dispose);
    downloader.on("critical-error", dispose);
    return dispose;
}
