import { beforeEach, describe, expect, test, vi } from "vitest";
import { createDefaultMuxers, FFmpegMuxer, MkvmergeMuxer, selectAvailableMuxer } from "@/core/muxer";
import { ExecutableExitError, isExecutableAvailable, runExecutable } from "@/core/muxer/executable_runner";
import logger from "@/utils/log";
import { ProcessAbortError } from "@/utils/process";

vi.mock("@/core/muxer/executable_runner", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/core/muxer/executable_runner")>();
    return {
        ...actual,
        isExecutableAvailable: vi.fn<typeof actual.isExecutableAvailable>(),
        runExecutable: vi.fn<typeof actual.runExecutable>(),
    };
});

const request = {
    inputs: [
        {
            trackId: "video",
            mediaTrack: { id: "logical-video", type: "video" as const },
            inputPath: "video track.ts",
        },
        {
            trackId: "audio-en",
            mediaTrack: { id: "logical-audio-en", type: "audio" as const },
            inputPath: "english audio track.ts",
        },
        {
            trackId: "audio-ja",
            mediaTrack: { id: "logical-audio-ja", type: "audio" as const },
            inputPath: "japanese audio track.ts",
        },
    ],
    outputPath: "mixed output.mkv",
};

beforeEach(() => {
    vi.mocked(isExecutableAvailable).mockReset().mockResolvedValue(true);
    vi.mocked(runExecutable).mockReset().mockResolvedValue(undefined);
});

describe("built-in muxers", () => {
    test("registers mkvmerge ahead of ffmpeg by default", () => {
        expect(createDefaultMuxers().map(({ name, outputContainer }) => [name, outputContainer.extension])).toEqual([
            ["mkvmerge", "mkv"],
            ["ffmpeg", "mp4"],
            ["ffmpeg", "mkv"],
        ]);
    });

    test("mkvmerge passes paths as direct process arguments", async () => {
        const muxer = new MkvmergeMuxer();

        await expect(muxer.isAvailable()).resolves.toBe(true);
        await muxer.mux(request);

        expect(isExecutableAvailable).toHaveBeenCalledWith("mkvmerge", ["--version"], undefined);
        expect(runExecutable).toHaveBeenCalledWith(
            "mkvmerge",
            [
                "--quiet",
                "--output",
                "mixed output.mkv",
                "video track.ts",
                "english audio track.ts",
                "japanese audio track.ts",
            ],
            undefined,
        );
    });

    test("reports mkvmerge warnings without rejecting completed muxing", async () => {
        vi.mocked(runExecutable).mockRejectedValueOnce(
            new ExecutableExitError("mkvmerge", 1, "Warning: check timestamps"),
        );
        const warning = vi.spyOn(logger, "warning").mockImplementation(() => undefined);

        await expect(new MkvmergeMuxer().mux(request)).resolves.toBeUndefined();
        expect(warning).toHaveBeenCalledWith(expect.stringContaining("Warning: check timestamps"));
    });

    test.each([
        new ExecutableExitError("mkvmerge", 2, "Invalid input"),
        new ExecutableExitError("mkvmerge", null, "Process terminated"),
        new Error("Executable could not be started"),
    ])("preserves mkvmerge process failures: %s", async (failure) => {
        vi.mocked(runExecutable).mockRejectedValueOnce(failure);

        await expect(new MkvmergeMuxer().mux(request)).rejects.toBe(failure);
    });

    test("continues to reject ffmpeg exit code 1", async () => {
        const failure = new ExecutableExitError("ffmpeg", 1, "Invalid input");
        vi.mocked(runExecutable).mockRejectedValueOnce(failure);

        await expect(new FFmpegMuxer().mux(request)).rejects.toBe(failure);
    });

    test("ffmpeg maps every input stream and copies codecs", async () => {
        const muxer = new FFmpegMuxer();
        const ffmpegRequest = { ...request, outputPath: "mixed output.mp4" };

        await expect(muxer.isAvailable()).resolves.toBe(true);
        await muxer.mux(ffmpegRequest);

        expect(isExecutableAvailable).toHaveBeenCalledWith("ffmpeg", ["-version"], undefined);
        expect(runExecutable).toHaveBeenCalledWith(
            "ffmpeg",
            [
                "-nostdin",
                "-hide_banner",
                "-loglevel",
                "error",
                "-n",
                "-i",
                "video track.ts",
                "-i",
                "english audio track.ts",
                "-i",
                "japanese audio track.ts",
                "-map",
                "0",
                "-map",
                "1",
                "-map",
                "2",
                "-c",
                "copy",
                "-movflags",
                "+faststart",
                "mixed output.mp4",
            ],
            undefined,
        );
    });

    test("selects FFmpeg for MKV output that preserves a shared timeline", async () => {
        const muxer = new FFmpegMuxer("mkv");
        await expect(selectAvailableMuxer([new MkvmergeMuxer(), muxer], { preserveTimestamps: true })).resolves.toBe(
            muxer,
        );
        await muxer.mux({
            inputs: [
                request.inputs[0],
                request.inputs[1],
                {
                    trackId: "subtitle-1",
                    mediaTrack: { id: "en", type: "subtitle", language: "eng", name: "English", isForced: true },
                    inputPath: "english.vtt",
                },
            ],
            outputPath: "result.mkv",
        });

        expect(isExecutableAvailable).toHaveBeenCalledTimes(1);
        expect(isExecutableAvailable).toHaveBeenCalledWith("ffmpeg", ["-version"], undefined);
        expect(runExecutable).toHaveBeenCalledWith(
            "ffmpeg",
            [
                "-nostdin",
                "-hide_banner",
                "-loglevel",
                "error",
                "-n",
                "-copyts",
                "-i",
                "video track.ts",
                "-i",
                "english audio track.ts",
                "-i",
                "english.vtt",
                "-map",
                "0:v?",
                "-map",
                "0:a?",
                "-map",
                "1:v?",
                "-map",
                "1:a?",
                "-map",
                "2:s:0",
                "-c",
                "copy",
                "-metadata:s:s:0",
                "title=English",
                "-metadata:s:s:0",
                "language=eng",
                "-disposition:s:0",
                "forced",
                "-avoid_negative_ts",
                "disabled",
                "-f",
                "matroska",
                "result.mkv",
            ],
            undefined,
        );
    });

    test("selects the first available candidate in priority order", async () => {
        vi.mocked(isExecutableAvailable).mockImplementation(async (command) => command === "ffmpeg");
        const mkvmerge = new MkvmergeMuxer();
        const ffmpeg = new FFmpegMuxer();

        await expect(selectAvailableMuxer([mkvmerge, ffmpeg])).resolves.toBe(ffmpeg);
        expect(vi.mocked(isExecutableAvailable).mock.calls.map(([command]) => command)).toEqual(["mkvmerge", "ffmpeg"]);
    });

    test("forwards signal through muxers and stops probing on abort", async () => {
        const controller = new AbortController();
        const mkvmerge = new MkvmergeMuxer();
        const ffmpeg = new FFmpegMuxer();

        await expect(mkvmerge.isAvailable(controller.signal)).resolves.toBe(true);
        await mkvmerge.mux({ ...request, signal: controller.signal });
        await ffmpeg.mux({ ...request, outputPath: "out.mp4", signal: controller.signal });

        expect(isExecutableAvailable).toHaveBeenCalledWith("mkvmerge", ["--version"], controller.signal);
        expect(runExecutable).toHaveBeenNthCalledWith(1, "mkvmerge", expect.any(Array), controller.signal);
        expect(runExecutable).toHaveBeenNthCalledWith(2, "ffmpeg", expect.any(Array), controller.signal);

        controller.abort();
        await expect(selectAvailableMuxer([mkvmerge, ffmpeg], { signal: controller.signal })).rejects.toBeInstanceOf(
            ProcessAbortError,
        );
    });
});
