import { Instance, render, Text } from "ink";
import { createElement } from "react";
import { ChunkDownloadedInfo } from "@/core/download/controller";
import { DownloadController } from "@/core/download/downloader";
import { bindExecutionContext } from "@/utils/context";
import logger from "@/utils/log";
import { formatSpeedMbps, renderDownloadProgress } from "./download_progress_view";

const REFRESH_INTERVAL_MS = 200;
const DEFAULT_TERMINAL_COLUMNS = 80;
const DEFAULT_TERMINAL_ROWS = 24;
// Task progress ends before output merging and muxing begin.
const DASHBOARD_STOP_EVENTS = ["downloaded", "finished", "critical-error"] as const;

/** Owns only terminal resources; snapshots remain the session's authoritative progress state. */
export function installCliDownloadProgress(downloader: DownloadController, live: boolean): () => void {
    // Both streams must share an interactive terminal so warnings cannot race redirected progress output.
    if (!process.stdout.isTTY || !process.stderr.isTTY || process.env.TERM === "dumb") {
        return installPlainTextProgress(downloader, live);
    }
    return installInkProgress(downloader, live);
}

function installPlainTextProgress(downloader: DownloadController, live: boolean): () => void {
    let disposed = false;
    const onChunkDownloaded = bindExecutionContext((info: ChunkDownloadedInfo) => {
        const bytesPerSecond = info.currentBytesPerSecond ?? downloader.getSnapshot().currentBytesPerSecond ?? 0;
        const bandwidth = formatSpeedMbps(bytesPerSecond);

        if (live) {
            logger.info(
                [
                    `Processing ${info.taskName} finished. (Completed: ${info.completedChunkCount} / ${info.totalChunkCount} discovered`,
                    `Successful: ${info.successfulChunkCount}`,
                    `Dropped: ${info.droppedChunkCount}`,
                    `Current Speed: ${bandwidth})`,
                ].join(" | "),
            );
            return;
        }

        const percentage =
            info.totalChunkCount === 0
                ? "100.00"
                : ((info.completedChunkCount / info.totalChunkCount) * 100).toFixed(2);
        logger.info(
            [
                `Processing ${info.taskName} finished. (Completed: ${info.completedChunkCount} / ${info.totalChunkCount} or ${percentage}%`,
                `Successful: ${info.successfulChunkCount}`,
                `Dropped: ${info.droppedChunkCount}`,
                `Current Speed: ${bandwidth}`,
                `Completion ETA: ${info.completionEta})`,
            ].join(" | "),
        );
    });

    downloader.on("chunk-downloaded", onChunkDownloaded);
    return () => {
        if (disposed) {
            return;
        }
        disposed = true;
        downloader.off("chunk-downloaded", onChunkDownloaded);
    };
}

function installInkProgress(downloader: DownloadController, live: boolean): () => void {
    const terminal = process.stdout;
    let instance: Instance | undefined;
    let previousFrame = "";
    let timer: ReturnType<typeof setInterval> | undefined;
    let disposed = false;

    const renderFrame = () =>
        renderDownloadProgress(
            downloader.getSnapshot(),
            live,
            terminal.columns || DEFAULT_TERMINAL_COLUMNS,
            terminal.rows || DEFAULT_TERMINAL_ROWS,
        ).join("\n");
    const createProgressElement = (text: string) => createElement(Text, { wrap: "truncate-end" }, text);

    const refresh = () => {
        if (!instance) {
            return;
        }
        const nextFrame = renderFrame();
        if (nextFrame !== previousFrame) {
            instance.rerender(createProgressElement(nextFrame));
            previousFrame = nextFrame;
        }
    };

    const start = () => {
        if (disposed || instance) {
            return;
        }
        // `parsed` follows interactive stream selection, which owns the terminal during preparation.
        previousFrame = renderFrame();
        instance = render(createProgressElement(previousFrame), {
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
        for (const event of DASHBOARD_STOP_EVENTS) {
            downloader.off(event, dispose);
        }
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
    for (const event of DASHBOARD_STOP_EVENTS) {
        downloader.on(event, dispose);
    }
    return dispose;
}
