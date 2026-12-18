import * as fs from "fs";
import * as http from "http";
import * as path from "path";
import { describe, expect, test, vi, type Mock } from "vitest";
import { createArchiveDownloader } from "@/core/archive";
import { createLiveDownloader } from "@/core/live";
import { MATROSKA_CONTAINER, MP4_CONTAINER } from "@/core/media_container";
import { Muxer } from "@/core/muxer";
import { webVttHLSProfile } from "@/core/source/hls/adapters/profiles/webvtt";
import { HLSPlaylistKind } from "@/core/source/hls/playlist/parser";
import { DownloadOutputTransform, DownloadSourceHttpClient } from "@/core/source/types";
import logger from "@/utils/log";
import { withTempDirectory } from "../../../helpers/filesystem";
import { close, listen } from "../../../helpers/http";

const files: Readonly<Record<string, string>> = {
    "/master.m3u8": [
        "#EXTM3U",
        '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",URI="en.m3u8"',
        '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Japanese",LANGUAGE="ja",FORCED=YES,URI="ja.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=800000,SUBTITLES="subs"',
        "video.m3u8",
    ].join("\n"),
    "/video.m3u8": "#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:41\n#EXTINF:4,\nvideo.ts\n#EXT-X-ENDLIST\n",
    "/en.m3u8": [
        "#EXTM3U",
        "#EXT-X-MEDIA-SEQUENCE:200",
        '#EXT-X-MAP:URI="header.vtt"',
        "#EXTINF:2,",
        "1.vtt",
        "#EXTINF:2,",
        "2.vtt",
        "#EXT-X-ENDLIST",
    ].join("\n"),
    "/ja.m3u8": "#EXTM3U\n#EXTINF:4,\nempty.vtt\n#EXT-X-ENDLIST\n",
    "/video.ts": "video",
    "/header.vtt": "WEBVTT\r\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:01.000\r\n\r\n",
    "/1.vtt": "one\n00:00:02.000 --> 00:00:03.000 align:start\nFirst <00:00:02.500>cue\n\n",
    "/2.vtt":
        "one\n00:00:02.000 --> 00:00:03.000 align:start\nFirst <00:00:02.500>cue\n\n00:04.000 --> 00:05.000\nSecond cue\n",
    "/empty.vtt": "WEBVTT\n\n",
};

async function withSubtitleServer(
    run: (url: string, requestedUrls: string[]) => Promise<void>,
    overrides: Readonly<Record<string, string | Buffer>> = {},
): Promise<void> {
    const resources: Record<string, string | Buffer> = { ...files, ...overrides };
    const requestedUrls: string[] = [];
    const server = http.createServer((request, response) => {
        const url = request.url ?? "";
        requestedUrls.push(url);
        const file = resources[url];
        if (file === undefined) {
            response.writeHead(404).end();
            return;
        }
        response.end(file);
    });
    const url = await listen(server);
    try {
        await run(`${url}/master.m3u8`, requestedUrls);
    } finally {
        await close(server);
    }
}

function createMockMkvMuxer(mux: Mock<Muxer["mux"]> = vi.fn<Muxer["mux"]>()): Muxer {
    return {
        name: "mkv",
        outputContainer: MATROSKA_CONTAINER,
        preservesTimestamps: true,
        isAvailable: async () => true,
        mux,
    };
}

async function createWebVttTransform(): Promise<DownloadOutputTransform> {
    const unusedHttp = {} as DownloadSourceHttpClient;
    const plan = await webVttHLSProfile.prepare({
        playlist: {
            kind: HLSPlaylistKind.Media,
            segments: [],
            keys: [],
            hasEndList: true,
            totalDuration: 0,
            averageSegmentDuration: 0,
        },
        explicitKeys: [],
        http: unusedHttp,
    });
    return plan.createOutputTransform!();
}

describe("HLS WebVTT subtitle downloads", () => {
    test("assembles mapped cues in a single MKV with video and every selected subtitle", async () => {
        await withSubtitleServer(async (url) => {
            await withTempDirectory("minyami-subtitles-", async (directory) => {
                const unsupported = vi.fn<Muxer["isAvailable"]>().mockResolvedValue(true);
                const mux = vi.fn<Muxer["mux"]>().mockImplementation(async ({ inputs, outputPath }) => {
                    expect(inputs.map(({ mediaTrack }) => mediaTrack.type)).toEqual(["video", "subtitle", "subtitle"]);
                    expect(inputs[2].mediaTrack).toMatchObject({ language: "ja", isForced: true });
                    expect(fs.readFileSync(inputs[0].inputPath, "utf8")).toBe("video");
                    expect(fs.readFileSync(inputs[1].inputPath, "utf8")).toBe(
                        "WEBVTT\n\none\n00:00:11.000 --> 00:00:12.000 align:start\nFirst <00:00:11.500>cue\n\n" +
                            "00:00:13.000 --> 00:00:14.000\nSecond cue\n\n",
                    );
                    expect(fs.readFileSync(inputs[2].inputPath, "utf8")).toBe("WEBVTT\n\n");
                    expect(path.extname(outputPath)).toBe(".mkv");
                    fs.writeFileSync(outputPath, "mux output");
                });
                const downloader = createArchiveDownloader(url, {
                    tempDir: directory,
                    output: path.join(directory, "result.mp4"),
                    streamSelector: (catalog) => catalog.options[0].tracks,
                    muxers: [
                        {
                            name: "mp4",
                            outputContainer: MP4_CONTAINER,
                            preservesTimestamps: true,
                            isAvailable: unsupported,
                            mux,
                        },
                        { name: "mkvmerge", outputContainer: MATROSKA_CONTAINER, isAvailable: unsupported, mux },
                        {
                            name: "mkv",
                            outputContainer: MATROSKA_CONTAINER,
                            preservesTimestamps: true,
                            isAvailable: async () => true,
                            mux,
                        },
                    ],
                });

                await downloader.download();

                expect(mux).toHaveBeenCalledTimes(1);
                expect(unsupported).not.toHaveBeenCalled();
                expect(downloader.getSnapshot().outputPaths).toEqual([path.join(directory, "result.mkv")]);
                expect(fs.readdirSync(directory)).toEqual(["result.mkv"]);
            });
        });
    });

    test("fails before downloading segments if no compatible MKV muxer is available", async () => {
        await withSubtitleServer(async (url, requestedUrls) => {
            await withTempDirectory("minyami-subtitles-", async (directory) => {
                const downloader = createArchiveDownloader(url, {
                    tempDir: directory,
                    output: path.join(directory, "result"),
                    streamSelector: (catalog) => catalog.options[0].tracks,
                    muxers: [],
                });

                await expect(downloader.download()).rejects.toThrow("MKV subtitle muxing requires FFmpeg");
                expect(requestedUrls).not.toContain("/video.ts");
                expect(requestedUrls).not.toContain("/header.vtt");
                expect(requestedUrls).not.toContain("/1.vtt");
                expect(requestedUrls).not.toContain("/empty.vtt");
                expect(fs.readdirSync(directory, { withFileTypes: true }).every((entry) => entry.isDirectory())).toBe(
                    true,
                );
            });
        });
    });

    test("strips STYLE, REGION, and NOTE blocks including after an empty leading segment and leading blank lines", async () => {
        const transform = await createWebVttTransform();
        const header = Buffer.from(
            "WEBVTT\r\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:01.000\r\n\r\nSTYLE  \r\n::cue { color: yellow; }\r\n",
        );

        expect(transform(Buffer.from("\r\n\r\n"), [header]).toString("utf8")).toBe("WEBVTT\n\n");
        expect(
            transform(
                Buffer.from(
                    "\n\nREGION \nid:r1\nwidth:40%\n\nSTYLE\n::cue { color: white; }\n\nNOTE comment\n\n" +
                        "00:00:02.000 --> 00:00:03.000 region:r1\nStyled cue\n",
                ),
                [header],
            ).toString("utf8"),
        ).toBe("00:00:11.000 --> 00:00:12.000 region:r1\nStyled cue\n\n");
    });

    test.each([
        {
            name: "fMP4-packaged subtitles",
            playlist: '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:2,\n1.m4s\n#EXT-X-ENDLIST\n',
        },
        {
            name: "TTML subtitles",
            playlist: "#EXTM3U\n#EXTINF:2,\n1.ttml\n#EXT-X-ENDLIST\n",
        },
    ])("rejects $name during preparation before downloading media", async ({ playlist }) => {
        await withSubtitleServer(
            async (url, requestedUrls) => {
                await withTempDirectory("minyami-subtitles-", async (directory) => {
                    const downloader = createArchiveDownloader(url, {
                        tempDir: directory,
                        output: path.join(directory, "result"),
                        streamSelector: (catalog) => [catalog.options[0].tracks[0], catalog.options[0].tracks[1]],
                        muxers: [createMockMkvMuxer()],
                    });

                    await expect(downloader.download()).rejects.toThrow("Only WebVTT subtitles are supported");
                    expect(requestedUrls).not.toContain("/video.ts");
                    expect(requestedUrls).not.toContain("/init.mp4");
                    expect(requestedUrls).not.toContain("/1.m4s");
                    expect(requestedUrls).not.toContain("/1.ttml");
                });
            },
            { "/en.m3u8": playlist },
        );
    });

    test("probes opaque subtitle URLs and rejects non-WebVTT content before downloading media", async () => {
        await withSubtitleServer(
            async (url, requestedUrls) => {
                await withTempDirectory("minyami-subtitles-", async (directory) => {
                    const downloader = createArchiveDownloader(url, {
                        tempDir: directory,
                        output: path.join(directory, "result"),
                        streamSelector: (catalog) => [catalog.options[0].tracks[0], catalog.options[0].tracks[1]],
                        muxers: [createMockMkvMuxer()],
                    });

                    await expect(downloader.download()).rejects.toThrow("Only WebVTT subtitles are supported");
                    expect(requestedUrls).toContain("/opaque-sub");
                    expect(requestedUrls).not.toContain("/video.ts");
                });
            },
            {
                "/en.m3u8": "#EXTM3U\n#EXTINF:2,\nopaque-sub\n#EXT-X-ENDLIST\n",
                "/opaque-sub": '<?xml version="1.0" encoding="UTF-8"?><tt xmlns="http://www.w3.org/ns/ttml"></tt>',
            },
        );
    });

    test("accepts opaque subtitle URLs when probing confirms a WebVTT header", async () => {
        await withSubtitleServer(
            async (url) => {
                await withTempDirectory("minyami-subtitles-", async (directory) => {
                    const mux = vi.fn<Muxer["mux"]>().mockImplementation(async ({ inputs, outputPath }) => {
                        expect(fs.readFileSync(inputs[1].inputPath, "utf8")).toBe(
                            "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nOpaque cue\n\n",
                        );
                        fs.writeFileSync(outputPath, "mux output");
                    });
                    const downloader = createArchiveDownloader(url, {
                        tempDir: directory,
                        output: path.join(directory, "result"),
                        streamSelector: (catalog) => [catalog.options[0].tracks[0], catalog.options[0].tracks[1]],
                        muxers: [createMockMkvMuxer(mux)],
                    });

                    await downloader.download();
                    expect(mux).toHaveBeenCalledTimes(1);
                });
            },
            {
                "/en.m3u8": "#EXTM3U\n#EXTINF:2,\nopaque-vtt\n#EXT-X-ENDLIST\n",
                "/opaque-vtt": "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nOpaque cue\n",
            },
        );
    });

    test("probes opaque EXT-X-MAP subtitle init segments and rejects non-WebVTT containers early", async () => {
        await withSubtitleServer(
            async (url, requestedUrls) => {
                await withTempDirectory("minyami-subtitles-", async (directory) => {
                    const downloader = createArchiveDownloader(url, {
                        tempDir: directory,
                        output: path.join(directory, "result"),
                        streamSelector: (catalog) => [catalog.options[0].tracks[0], catalog.options[0].tracks[1]],
                        muxers: [createMockMkvMuxer()],
                    });

                    await expect(downloader.download()).rejects.toThrow("Only WebVTT subtitles are supported");
                    expect(requestedUrls).toContain("/opaque-init");
                    expect(requestedUrls).not.toContain("/opaque-frag");
                    expect(requestedUrls).not.toContain("/video.ts");
                });
            },
            {
                "/en.m3u8": '#EXTM3U\n#EXT-X-MAP:URI="opaque-init"\n#EXTINF:2,\nopaque-frag\n#EXT-X-ENDLIST\n',
                "/opaque-init": Buffer.from("\x00\x00\x00\x18ftypiso6\x00\x00\x00\x00iso6mp41", "latin1"),
                "/opaque-frag": Buffer.from("\x00\x00\x00\x08moof", "latin1"),
            },
        );
    });

    test("reports temporary directory path when archive subtitle muxing fails with recoverable outputs", async () => {
        const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
        try {
            await withSubtitleServer(async (url) => {
                await withTempDirectory("minyami-subtitles-", async (directory) => {
                    const mux = vi.fn<Muxer["mux"]>().mockRejectedValue(new Error("ffmpeg failed"));
                    const downloader = createArchiveDownloader(url, {
                        tempDir: directory,
                        output: path.join(directory, "result"),
                        streamSelector: (catalog) => [catalog.options[0].tracks[0], catalog.options[0].tracks[1]],
                        muxers: [createMockMkvMuxer(mux)],
                    });

                    await expect(downloader.download()).rejects.toThrow("ffmpeg failed");
                    expect(info).toHaveBeenCalledWith(
                        `Your temporary files are located at [${path.resolve(downloader.getSnapshot().tempPath)}]`,
                    );
                });
            });
        } finally {
            info.mockRestore();
        }
    });

    test("deduplicates crossing cues despite renumbered IDs and 1ms timestamp rounding, and handles tolerant WebVTT fields", async () => {
        const transform = await createWebVttTransform();
        const first = Buffer.from(
            [
                "WEBVTT",
                // Whitespace around comma and MPEGTS value exceeding 2^33.
                "X-TIMESTAMP-MAP=MPEGTS:8589934592, LOCAL:00:00:00.000",
                "",
                "1",
                "00:00:01.000 --> 00:00:01.000",
                "Zero-duration cue skipped",
                "",
                "2",
                "00:00:02.000 --> 00:00:05.000 align:start",
                "Crossing cue",
            ].join("\n"),
        );
        const second = Buffer.from(
            [
                "WEBVTT",
                // Off by 90 ticks (1ms) from first segment's MPEGTS, with renumbered cue ID "1".
                "X-TIMESTAMP-MAP=MPEGTS:8589934682,LOCAL:00:00:00.000",
                "",
                "1",
                "00:00:02.000 --> 00:00:05.000 align:start",
                "Crossing cue",
                "",
                "2",
                "00:00:06.000 --> 00:00:07.000",
                "Next cue",
            ].join("\n"),
        );

        const firstOutput = transform(first, []).toString("utf8");
        const secondOutput = transform(second, []).toString("utf8");

        expect(firstOutput).not.toContain("Zero-duration cue skipped");
        expect(firstOutput).toContain("Crossing cue");
        expect(secondOutput).not.toContain("Crossing cue");
        expect(secondOutput).toContain("Next cue");
        const invertedTransform = await createWebVttTransform();
        expect(() => invertedTransform(Buffer.from("WEBVTT\n\n00:00:05.000 --> 00:00:02.000\nInverted\n"), [])).toThrow(
            "must not precede",
        );
    });

    test("orders non-subtitle tracks ahead of subtitles regardless of selector return order", async () => {
        await withSubtitleServer(async (url) => {
            await withTempDirectory("minyami-subtitles-", async (directory) => {
                const mux = vi.fn<Muxer["mux"]>().mockImplementation(async ({ inputs, outputPath }) => {
                    expect(inputs.map(({ mediaTrack }) => mediaTrack.type)).toEqual(["video", "subtitle"]);
                    fs.writeFileSync(outputPath, "mux output");
                });
                const downloader = createArchiveDownloader(url, {
                    tempDir: directory,
                    output: path.join(directory, "result"),
                    streamSelector: (catalog) => [catalog.options[0].tracks[1], catalog.options[0].tracks[0]],
                    muxers: [createMockMkvMuxer(mux)],
                });

                await downloader.download();
                expect(mux).toHaveBeenCalledTimes(1);
            });
        });
    });

    test("enforces slice, noMerge, subtitle-only, discontinuity, Packed AAC, and split-track guardrails", async () => {
        await withSubtitleServer(async (url) => {
            await withTempDirectory("minyami-subtitles-", async (directory) => {
                const sliced = createArchiveDownloader(url, {
                    tempDir: directory,
                    output: path.join(directory, "sliced"),
                    slice: "00:00-00:02",
                    streamSelector: (catalog) => catalog.options[0].tracks,
                    muxers: [createMockMkvMuxer()],
                });
                await expect(sliced.download()).rejects.toThrow("requires a full download");

                const noMerge = createArchiveDownloader(url, {
                    tempDir: directory,
                    output: path.join(directory, "nomerge"),
                    noMerge: true,
                    streamSelector: (catalog) => catalog.options[0].tracks,
                    muxers: [createMockMkvMuxer()],
                });
                await expect(noMerge.download()).rejects.toThrow("Selected subtitle tracks require MKV muxing");

                const subtitleOnly = createArchiveDownloader(url, {
                    tempDir: directory,
                    output: path.join(directory, "subonly"),
                    streamSelector: (catalog) => [catalog.options[0].tracks[1]],
                    muxers: [createMockMkvMuxer()],
                });
                await expect(subtitleOnly.download()).rejects.toThrow("Select an audio or video track");
            });
        });

        await withSubtitleServer(
            async (url) => {
                await withTempDirectory("minyami-subtitles-", async (directory) => {
                    const downloader = createArchiveDownloader(url, {
                        tempDir: directory,
                        output: path.join(directory, "discontinuity"),
                        streamSelector: (catalog) => [catalog.options[0].tracks[0], catalog.options[0].tracks[1]],
                        muxers: [createMockMkvMuxer()],
                    });
                    await expect(downloader.download()).rejects.toThrow("without timeline discontinuities");
                });
            },
            {
                "/video.m3u8":
                    "#EXTM3U\n#EXTINF:2,\nvideo.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:2,\nvideo.ts\n#EXT-X-ENDLIST\n",
            },
        );

        await withSubtitleServer(
            async (url) => {
                await withTempDirectory("minyami-subtitles-", async (directory) => {
                    const mux = vi.fn<Muxer["mux"]>().mockImplementation(async ({ outputPath }) => {
                        fs.writeFileSync(outputPath, "mux output");
                    });
                    const downloader = createArchiveDownloader(url, {
                        tempDir: directory,
                        output: path.join(directory, "after-endlist"),
                        streamSelector: (catalog) => [catalog.options[0].tracks[0], catalog.options[0].tracks[1]],
                        muxers: [createMockMkvMuxer(mux)],
                    });
                    await downloader.download();
                    expect(mux).toHaveBeenCalledTimes(1);
                });
            },
            { "/video.m3u8": "#EXTM3U\n#EXTINF:4,\nvideo.ts\n#EXT-X-ENDLIST\n#EXT-X-DISCONTINUITY\n" },
        );

        await withSubtitleServer(
            async (url) => {
                await withTempDirectory("minyami-subtitles-", async (directory) => {
                    const downloader = createArchiveDownloader(url, {
                        tempDir: directory,
                        output: path.join(directory, "aac"),
                        streamSelector: (catalog) => [catalog.options[0].tracks[0], catalog.options[0].tracks[1]],
                        muxers: [createMockMkvMuxer()],
                    });
                    await expect(downloader.download()).rejects.toThrow("requires MPEG-TS or fMP4");
                });
            },
            { "/video.m3u8": "#EXTM3U\n#EXTINF:4,\naudio.aac\n#EXT-X-ENDLIST\n", "/audio.aac": "aac" },
        );

        await withSubtitleServer(
            async (url) => {
                await withTempDirectory("minyami-subtitles-", async (directory) => {
                    const downloader = createArchiveDownloader(url, {
                        tempDir: directory,
                        output: path.join(directory, "split"),
                        taskAttempts: 1,
                        streamSelector: (catalog) => [catalog.options[0].tracks[0], catalog.options[0].tracks[1]],
                        muxers: [createMockMkvMuxer()],
                    });
                    await expect(downloader.download()).rejects.toThrow("split into multiple output files");
                });
            },
            {
                "/en.m3u8": [
                    "#EXTM3U",
                    '#EXT-X-MAP:URI="header.vtt"',
                    "#EXTINF:2,",
                    "1.vtt",
                    "#EXTINF:2,",
                    "missing.vtt",
                    "#EXTINF:2,",
                    "2.vtt",
                    "#EXT-X-ENDLIST",
                ].join("\n"),
            },
        );
    });

    test("hides subtitle tracks from the stream catalog in live mode", async () => {
        await withSubtitleServer(async (url) => {
            await withTempDirectory("minyami-subtitles-", async (directory) => {
                const seenTypes: string[] = [];
                const downloader = createLiveDownloader(url, {
                    tempDir: directory,
                    output: path.join(directory, "live"),
                    streamSelector: (catalog) => {
                        seenTypes.push(...catalog.tracks.map((track) => track.type));
                        return undefined;
                    },
                });

                await downloader.download();
                expect(seenTypes).toEqual(["video"]);
            });
        });
    });
});
