import * as crypto from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as path from "path";
import { describe, expect, test, vi } from "vitest";
import { ChunkDownloadedInfo } from "@/core/download/controller";
import { createDownloader } from "@/core/download/downloader";
import { MPEG_TS_CONTAINER } from "@/core/media_container";
import { DownloadSource } from "@/core/source/types";
import logger, { Logger } from "@/utils/log";
import { withTempDirectory } from "../../helpers/filesystem";
import { close, listen, withMediaServer } from "../../helpers/http";

describe("createDownloader", () => {
    test.each([false, true])(
        "reports current speed from long completed chunks for continuous=%s",
        async (continuous) => {
            const clock = vi.spyOn(performance, "now").mockReturnValue(0);
            const downloadedChunks: ChunkDownloadedInfo[] = [];
            const payload = Buffer.alloc(125_000, "a");
            let requests = 0;
            const server = http.createServer((_request, response) => {
                requests++;
                clock.mockReturnValue(requests * 20_000);
                response.statusCode = requests === 1 ? 500 : 200;
                response.end(payload);
            });
            const baseUrl = await listen(server);

            try {
                await withTempDirectory("minyami-bandwidth-log-", async (directory) => {
                    const output = path.join(directory, "bandwidth.ts");
                    const source: DownloadSource = {
                        sourcePath: "custom://bandwidth",
                        continuous,
                        async prepare() {
                            return {
                                container: MPEG_TS_CONTAINER,
                                tracks: [
                                    {
                                        id: "main",
                                        mediaTrack: { id: "logical-main", type: "video" },
                                        sourcePath: this.sourcePath,
                                    },
                                ],
                            };
                        },
                        async *discover() {
                            yield {
                                trackId: "main",
                                items: [{ url: `${baseUrl}/chunk.ts`, kind: "media", duration: 1 }],
                                totalItemCount: 1,
                            };
                        },
                    };
                    const consoleInfo = vi.spyOn(console, "info").mockImplementation(() => undefined);
                    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
                    const downloader = createDownloader(source, {
                        output,
                        tempDir: directory,
                        taskAttempts: 2,
                        logger: false,
                    });
                    downloader.on("chunk-downloaded", (info) => downloadedChunks.push(info));

                    await downloader.download();

                    expect(requests).toBe(2);
                    expect(downloadedChunks).toHaveLength(1);
                    expect(downloadedChunks[0].currentBytesPerSecond).toBe(6250);
                    expect(downloader.getSnapshot().currentBytesPerSecond).toBe(6250);
                    expect(consoleInfo).not.toHaveBeenCalled();
                    expect(consoleWarn).not.toHaveBeenCalled();
                    expect(fs.readFileSync(output)).toEqual(payload);
                });
            } finally {
                await close(server);
            }
        },
    );

    test("isolates concurrent session logs via the execution-context logger without writing to console", async () => {
        const consoleInfo = vi.spyOn(console, "info").mockImplementation(() => undefined);
        const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const firstLogs: string[] = [];
        const secondLogs: string[] = [];
        const createRecorder = (entries: string[]): Logger => ({
            debug: vi.fn(),
            info: (message) => entries.push(message),
            warning: vi.fn(),
            error: vi.fn(),
        });

        await withMediaServer(async (playlistUrl) => {
            const baseUrl = new URL(playlistUrl).origin;
            await withTempDirectory("minyami-injected-logger-", async (directory) => {
                const createSource = (label: string): DownloadSource => ({
                    sourcePath: `custom://${label}`,
                    continuous: false,
                    async prepare() {
                        logger.info(`Source prepared: ${label}`);
                        return {
                            container: MPEG_TS_CONTAINER,
                            tracks: [
                                {
                                    id: "main",
                                    mediaTrack: { id: "logical-main", type: "video" },
                                    sourcePath: this.sourcePath,
                                },
                            ],
                        };
                    },
                    async *discover() {
                        logger.info(`Source discovering: ${label}`);
                        yield {
                            trackId: "main",
                            items: [{ url: `${baseUrl}/0.ts`, kind: "media", duration: 1 }],
                            totalItemCount: 1,
                        };
                    },
                });
                const first = createDownloader(createSource("first"), {
                    output: path.join(directory, "first.ts"),
                    tempDir: directory,
                    logger: createRecorder(firstLogs),
                });
                const second = createDownloader(createSource("second"), {
                    output: path.join(directory, "second.ts"),
                    tempDir: directory,
                    logger: createRecorder(secondLogs),
                });

                await Promise.all([first.download(), second.download()]);

                expect(firstLogs).toContain("Source prepared: first");
                expect(firstLogs).toContain("Source discovering: first");
                expect(firstLogs).not.toContain("Source prepared: second");
                expect(secondLogs).toContain("Source prepared: second");
                expect(secondLogs).toContain("Source discovering: second");
                expect(secondLogs).not.toContain("Source prepared: first");
                expect(consoleInfo).not.toHaveBeenCalled();
                expect(consoleWarn).not.toHaveBeenCalled();
                expect(consoleError).not.toHaveBeenCalled();
            });
        });
    });

    test("writes versioned recovery metadata before publishing parsed", async () => {
        await withTempDirectory("minyami-task-metadata-", async (directory) => {
            const output = path.join(directory, "metadata.ts");
            const source: DownloadSource = {
                sourcePath: "custom://metadata",
                continuous: false,
                async prepare() {
                    return {
                        container: MPEG_TS_CONTAINER,
                        tracks: [
                            {
                                id: "main",
                                mediaTrack: { id: "logical-main", type: "video", height: 720 },
                                sourcePath: "custom://metadata/main",
                            },
                        ],
                    };
                },
                async *discover() {
                    yield { trackId: "main", items: [], totalItemCount: 0 };
                },
            };
            const downloader = createDownloader(source, {
                output,
                tempDir: directory,
                threads: 3,
                sourceRequestAttempts: 2,
                taskAttempts: 4,
                noMerge: true,
                cookies: "session=secret",
                headers: "Authorization: secret",
            });
            let metadata: Record<string, unknown> | undefined;
            downloader.once("parsed", () => {
                metadata = JSON.parse(
                    fs.readFileSync(path.join(downloader.getSnapshot().tempPath, "task.json"), "utf8"),
                );
            });

            await downloader.download();

            const snapshot = downloader.getSnapshot();
            expect(metadata).toEqual({
                schemaVersion: 1,
                sourcePath: "custom://metadata",
                continuous: false,
                tempPath: snapshot.tempPath,
                outputBasePath: path.join(directory, "metadata"),
                startedAt: snapshot.startedAt,
                configuration: {
                    threads: 3,
                    sourceRequestAttempts: 2,
                    taskAttempts: 4,
                    noMerge: true,
                    keepTemporaryFiles: false,
                    keepEncryptedChunks: false,
                },
                sourceContainer: MPEG_TS_CONTAINER,
                tracks: [
                    {
                        id: "main",
                        mediaTrack: { id: "logical-main", type: "video", height: 720 },
                        sourcePath: "custom://metadata/main",
                        container: MPEG_TS_CONTAINER,
                        tempPath: path.join(snapshot.tempPath, "main"),
                        plannedOutputPath: output,
                    },
                ],
            });
            expect(JSON.stringify(metadata)).not.toContain("secret");
            expect(fs.existsSync(path.join(snapshot.tempPath, "task.json"))).toBe(true);
        });
    });

    test("downloads and merges protocol-neutral items from a custom source", async () => {
        await withMediaServer(async (playlistUrl, expectedOutput) => {
            await withTempDirectory("minyami-custom-source-", async (directory) => {
                const output = path.join(directory, "custom.ts");
                const source: DownloadSource = {
                    sourcePath: "custom://media",
                    continuous: false,
                    async prepare() {
                        return {
                            container: MPEG_TS_CONTAINER,
                            tracks: [
                                {
                                    id: "main",
                                    mediaTrack: { id: "logical-main", type: "video" },
                                    sourcePath: this.sourcePath,
                                },
                            ],
                        };
                    },
                    async *discover() {
                        yield {
                            trackId: "main",
                            items: [
                                { url: new URL("/0.ts", playlistUrl).href, kind: "init" },
                                { url: new URL("/1.ts", playlistUrl).href, kind: "media", duration: 1 },
                            ],
                            totalItemCount: 2,
                        };
                    },
                };
                const downloader = createDownloader(source, { output, tempDir: directory, threads: 2 });
                let finished = false;
                const finalizingStatuses: string[] = [];
                downloader.once("finished", () => {
                    finished = true;
                });
                downloader.once("downloaded", () => {
                    finalizingStatuses.push(downloader.getSnapshot().status);
                    downloader.stop();
                    finalizingStatuses.push(downloader.getSnapshot().status);
                });

                await downloader.download();

                expect(finished).toBe(true);
                expect(finalizingStatuses).toEqual(["merging", "merging"]);
                expect(downloader.getSnapshot()).toMatchObject({
                    status: "finished",
                    sourcePath: "custom://media",
                    totalChunkCount: 2,
                    completedChunkCount: 2,
                    successfulChunkCount: 2,
                    droppedChunkCount: 0,
                    successfulDuration: 1,
                    pendingTaskCount: 0,
                    isEnd: true,
                });
                expect(fs.readFileSync(output)).toEqual(expectedOutput);
            });
        });
    });

    test("uses keys prepared by a custom source to decrypt its items", async () => {
        const key = Buffer.from("0123456789abcdef");
        const iv = Buffer.alloc(16);
        iv[15] = 1;
        const expected = Buffer.from("custom encrypted payload");
        const cipher = crypto.createCipheriv("aes-128-cbc", key, iv);
        const encrypted = Buffer.concat([cipher.update(expected), cipher.final()]);
        let itemRequests = 0;
        const server = http.createServer((_request, response) => {
            itemRequests++;
            response.end(encrypted);
        });
        const baseUrl = await listen(server);

        try {
            await withTempDirectory("minyami-custom-encrypted-source-", async (directory) => {
                const output = path.join(directory, "custom-encrypted.ts");
                const keyId = "custom:media-key";
                const source: DownloadSource = {
                    sourcePath: "custom://encrypted-media",
                    continuous: false,
                    async prepare(context) {
                        context.keys.set(keyId, key.toString("hex"));
                        return {
                            container: MPEG_TS_CONTAINER,
                            tracks: [
                                {
                                    id: "main",
                                    mediaTrack: { id: "logical-main", type: "video" },
                                    sourcePath: this.sourcePath,
                                },
                            ],
                        };
                    },
                    async *discover() {
                        yield {
                            trackId: "main",
                            items: [
                                {
                                    url: `${baseUrl}/encrypted.ts`,
                                    kind: "media",
                                    duration: 1,
                                    encryption: {
                                        scheme: "aes-128-cbc",
                                        keyId,
                                        iv: iv.toString("hex"),
                                    },
                                },
                            ],
                            totalItemCount: 1,
                        };
                    },
                };
                const downloader = createDownloader(source, { output, tempDir: directory });

                await downloader.download();

                expect(itemRequests).toBe(1);
                expect(downloader.getSnapshot()).toMatchObject({
                    completedChunkCount: 1,
                    successfulChunkCount: 1,
                    successfulDuration: 1,
                });
                expect(fs.readFileSync(output)).toEqual(expected);
            });
        } finally {
            await close(server);
        }
    });

    test("publishes the failed lifecycle when source preparation fails", async () => {
        await withTempDirectory("minyami-failure-", async (directory) => {
            const source: DownloadSource = {
                sourcePath: "custom://failure",
                continuous: false,
                async prepare() {
                    throw new Error("source preparation failed");
                },
                async *discover() {
                    yield { trackId: "main", items: [] };
                },
            };
            const downloader = createDownloader(source, { tempDir: directory });
            let criticalError: unknown;
            downloader.once("critical-error", (error) => {
                criticalError = error;
            });

            await expect(downloader.download()).rejects.toThrow("source preparation failed");

            expect(criticalError).toBeInstanceOf(Error);
            expect(downloader.getSnapshot().status).toBe("failed");
            expect(
                JSON.parse(fs.readFileSync(path.join(downloader.getSnapshot().tempPath, "task.json"), "utf8")),
            ).toMatchObject({
                schemaVersion: 1,
                sourcePath: "custom://failure",
                tracks: [],
            });
        });
    });

    test("finishes preparation cancellation without publishing download or error events", async () => {
        await withTempDirectory("minyami-cancelled-source-", async (directory) => {
            const output = path.join(directory, "cancelled.ts");
            const source: DownloadSource = {
                sourcePath: "custom://cancelled",
                continuous: false,
                async prepare() {
                    return { cancelled: true };
                },
                async *discover() {
                    throw new Error("Cancelled sources must not start discovery.");
                },
            };
            const downloader = createDownloader(source, { output, tempDir: directory });
            const events: string[] = [];
            for (const event of ["parsed", "downloaded", "critical-error", "finished"] as const) {
                downloader.on(event, () => events.push(event));
            }

            await expect(downloader.download()).resolves.toBeUndefined();

            expect(events).toEqual(["finished"]);
            expect(downloader.getSnapshot()).toMatchObject({
                status: "finished",
                isEnd: true,
                totalChunkCount: 0,
                completedChunkCount: 0,
            });
            expect(fs.existsSync(output)).toBe(false);
            expect(fs.readdirSync(directory)).toEqual([]);
        });
    });

    test("treats a graceful stop during preparation as cancellation", async () => {
        await withTempDirectory("minyami-stop-preparing-", async (directory) => {
            let preparationStarted!: () => void;
            const started = new Promise<void>((resolve) => {
                preparationStarted = resolve;
            });
            const source: DownloadSource = {
                sourcePath: "custom://slow-prepare",
                continuous: true,
                async prepare(_context, signal) {
                    preparationStarted();
                    return new Promise((_resolve, reject) => {
                        signal.addEventListener("abort", () => reject(new Error("preparation aborted")), {
                            once: true,
                        });
                    });
                },
                async *discover() {
                    throw new Error("Stopped preparation must not start discovery.");
                },
            };
            const downloader = createDownloader(source, { tempDir: directory });
            const events: string[] = [];
            downloader.on("critical-error", () => events.push("critical-error"));
            downloader.on("finished", () => events.push("finished"));

            const completion = downloader.download();
            await started;
            downloader.stop();
            expect(downloader.getSnapshot().status).toBe("stopping");

            await expect(completion).resolves.toBeUndefined();
            expect(events).toEqual(["finished"]);
            expect(downloader.getSnapshot()).toMatchObject({ status: "finished", isEnd: true });
            expect(fs.readdirSync(directory)).toEqual([]);
        });
    });

    test("isolates observer failures from successful task commits", async () => {
        await withMediaServer(async (playlistUrl, expectedOutput) => {
            await withTempDirectory("minyami-observer-failure-", async (directory) => {
                const output = path.join(directory, "observer.ts");
                const source: DownloadSource = {
                    sourcePath: "custom://observer",
                    continuous: false,
                    async prepare() {
                        return {
                            container: MPEG_TS_CONTAINER,
                            tracks: [
                                {
                                    id: "main",
                                    mediaTrack: { id: "logical-main", type: "video" },
                                    sourcePath: this.sourcePath,
                                },
                            ],
                        };
                    },
                    async *discover() {
                        yield {
                            trackId: "main",
                            items: [
                                { url: new URL("/0.ts", playlistUrl).href, kind: "init" },
                                { url: new URL("/1.ts", playlistUrl).href, kind: "media", duration: 1 },
                            ],
                            totalItemCount: 2,
                        };
                    },
                };
                const downloader = createDownloader(source, { output, tempDir: directory, taskAttempts: 2 });
                let laterObserverCalls = 0;
                downloader.on("chunk-downloaded", () => {
                    throw new Error("observer failed");
                });
                downloader.on("chunk-downloaded", () => laterObserverCalls++);

                await expect(downloader.download()).resolves.toBeUndefined();

                expect(laterObserverCalls).toBe(2);
                expect(downloader.getSnapshot()).toMatchObject({
                    status: "finished",
                    completedChunkCount: 2,
                    successfulChunkCount: 2,
                    droppedChunkCount: 0,
                });
                expect(fs.readFileSync(output)).toEqual(expectedOutput);
            });
        });
    });

    test("hard abort cancels active task I/O before publishing a stable terminal event", async () => {
        let requestStarted!: () => void;
        const started = new Promise<void>((resolve) => {
            requestStarted = resolve;
        });
        let responseTimer: NodeJS.Timeout | undefined;
        const server = http.createServer((_request, response) => {
            requestStarted();
            responseTimer = setTimeout(() => response.end("late payload"), 1000);
        });
        const baseUrl = await listen(server);

        try {
            await withTempDirectory("minyami-hard-abort-", async (directory) => {
                const source: DownloadSource = {
                    sourcePath: "custom://hard-abort",
                    continuous: true,
                    async prepare() {
                        return {
                            container: MPEG_TS_CONTAINER,
                            tracks: [
                                {
                                    id: "main",
                                    mediaTrack: { id: "logical-main", type: "video" },
                                    sourcePath: this.sourcePath,
                                },
                            ],
                        };
                    },
                    async *discover(_context, signal) {
                        yield {
                            trackId: "main",
                            items: [{ url: `${baseUrl}/slow.ts`, kind: "media", duration: 1 }],
                        };
                        await new Promise<void>((resolve) => {
                            signal.addEventListener("abort", () => resolve(), { once: true });
                        });
                    },
                };
                const downloader = createDownloader(source, { tempDir: directory });
                const events: string[] = [];
                downloader.on("chunk-downloaded", () => events.push("chunk-downloaded"));
                downloader.on("finished", () => events.push("finished"));

                const completion = downloader.download();
                await started;
                downloader.abort();
                await expect(completion).resolves.toBeUndefined();

                expect(events).toEqual(["finished"]);
                expect(downloader.getSnapshot()).toMatchObject({
                    status: "aborted",
                    completedChunkCount: 0,
                    runningTaskCount: 0,
                    pendingTaskCount: 0,
                    isEnd: true,
                });
            });
        } finally {
            if (responseTimer) {
                clearTimeout(responseTimer);
            }
            await close(server);
        }
    });
});
