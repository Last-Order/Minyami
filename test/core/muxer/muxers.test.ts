import { describe, expect, test, vi } from "vitest";
import { createDefaultMuxers, selectAvailableMuxer } from "@/core/muxer";
import { ExecutableExitError, ExecutableRunOptions, ExecutableRunner } from "@/core/muxer/executable_runner";
import { createFFmpegMuxer } from "@/core/muxer/ffmpeg";
import { createMkvmergeMuxer } from "@/core/muxer/mkvmerge";
import logger from "@/utils/log";
import { ProcessAbortError } from "@/utils/process";

class RecordingRunner implements ExecutableRunner {
    readonly availabilityChecks: {
        command: string;
        arguments_: readonly string[];
        options?: ExecutableRunOptions;
    }[] = [];
    readonly runs: { command: string; arguments_: readonly string[]; options?: ExecutableRunOptions }[] = [];

    constructor(private readonly availableCommands: readonly string[]) {}

    async isAvailable(
        command: string,
        arguments_: readonly string[],
        options?: ExecutableRunOptions,
    ): Promise<boolean> {
        this.availabilityChecks.push({ command, arguments_, ...(options ? { options } : {}) });
        return this.availableCommands.includes(command);
    }

    async run(command: string, arguments_: readonly string[], options?: ExecutableRunOptions): Promise<void> {
        this.runs.push({ command, arguments_, ...(options ? { options } : {}) });
    }
}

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

describe("built-in muxers", () => {
    test("registers mkvmerge ahead of ffmpeg by default", () => {
        expect(createDefaultMuxers().map(({ name, outputContainer }) => [name, outputContainer.extension])).toEqual([
            ["mkvmerge", "mkv"],
            ["ffmpeg", "mp4"],
            ["ffmpeg", "mkv"],
        ]);
    });

    test("mkvmerge passes paths as direct process arguments", async () => {
        const runner = new RecordingRunner(["mkvmerge"]);
        const muxer = createMkvmergeMuxer(runner);

        await expect(muxer.isAvailable()).resolves.toBe(true);
        await muxer.mux(request);

        expect(runner.availabilityChecks).toEqual([{ command: "mkvmerge", arguments_: ["--version"] }]);
        expect(runner.runs).toEqual([
            {
                command: "mkvmerge",
                arguments_: [
                    "--quiet",
                    "--output",
                    "mixed output.mkv",
                    "video track.ts",
                    "english audio track.ts",
                    "japanese audio track.ts",
                ],
            },
        ]);
    });

    test("reports mkvmerge warnings without rejecting completed muxing", async () => {
        const runner = new RecordingRunner(["mkvmerge"]);
        vi.spyOn(runner, "run").mockRejectedValue(new ExecutableExitError("mkvmerge", 1, "Warning: check timestamps"));
        const warning = vi.spyOn(logger, "warning").mockImplementation(() => undefined);

        await expect(createMkvmergeMuxer(runner).mux(request)).resolves.toBeUndefined();
        expect(warning).toHaveBeenCalledWith(expect.stringContaining("Warning: check timestamps"));
    });

    test.each([
        new ExecutableExitError("mkvmerge", 2, "Invalid input"),
        new ExecutableExitError("mkvmerge", null, "Process terminated"),
        new Error("Executable could not be started"),
    ])("preserves mkvmerge process failures: %s", async (failure) => {
        const runner = new RecordingRunner(["mkvmerge"]);
        vi.spyOn(runner, "run").mockRejectedValue(failure);

        await expect(createMkvmergeMuxer(runner).mux(request)).rejects.toBe(failure);
    });

    test("continues to reject ffmpeg exit code 1", async () => {
        const runner = new RecordingRunner(["ffmpeg"]);
        const failure = new ExecutableExitError("ffmpeg", 1, "Invalid input");
        vi.spyOn(runner, "run").mockRejectedValue(failure);

        await expect(createFFmpegMuxer(runner).mux(request)).rejects.toBe(failure);
    });

    test("ffmpeg maps every input stream and copies codecs", async () => {
        const runner = new RecordingRunner(["ffmpeg"]);
        const muxer = createFFmpegMuxer(runner);
        const ffmpegRequest = { ...request, outputPath: "mixed output.mp4" };

        await expect(muxer.isAvailable()).resolves.toBe(true);
        await muxer.mux(ffmpegRequest);

        expect(runner.availabilityChecks).toEqual([{ command: "ffmpeg", arguments_: ["-version"] }]);
        expect(runner.runs).toEqual([
            {
                command: "ffmpeg",
                arguments_: [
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
            },
        ]);
    });

    test("selects FFmpeg for MKV output that preserves a shared timeline", async () => {
        const runner = new RecordingRunner(["mkvmerge", "ffmpeg"]);
        const muxer = createFFmpegMuxer(runner, "mkv");
        await expect(
            selectAvailableMuxer([createMkvmergeMuxer(runner), muxer], { preserveTimestamps: true }),
        ).resolves.toBe(muxer);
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

        expect(runner.availabilityChecks).toEqual([{ command: "ffmpeg", arguments_: ["-version"] }]);
        expect(runner.runs[0].command).toBe("ffmpeg");
        expect(runner.runs[0].arguments_).toEqual([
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
        ]);
    });

    test("selects the first available candidate in priority order", async () => {
        const runner = new RecordingRunner(["ffmpeg"]);
        const mkvmerge = createMkvmergeMuxer(runner);
        const ffmpeg = createFFmpegMuxer(runner);

        await expect(selectAvailableMuxer([mkvmerge, ffmpeg])).resolves.toBe(ffmpeg);
        expect(runner.availabilityChecks.map((check) => check.command)).toEqual(["mkvmerge", "ffmpeg"]);
    });

    test("forwards signal and timeoutMs through muxers and stops probing on abort", async () => {
        const runner = new RecordingRunner(["mkvmerge", "ffmpeg"]);
        const controller = new AbortController();
        const mkvmerge = createMkvmergeMuxer(runner);
        const ffmpeg = createFFmpegMuxer(runner);

        await expect(mkvmerge.isAvailable(controller.signal)).resolves.toBe(true);
        await mkvmerge.mux({ ...request, signal: controller.signal, timeoutMs: 5000 });
        await ffmpeg.mux({ ...request, outputPath: "out.mp4", signal: controller.signal, timeoutMs: 7000 });

        expect(runner.availabilityChecks[0].options).toEqual({ signal: controller.signal });
        expect(runner.runs[0].options).toEqual({ signal: controller.signal, timeoutMs: 5000 });
        expect(runner.runs[1].options).toEqual({ signal: controller.signal, timeoutMs: 7000 });

        controller.abort();
        await expect(selectAvailableMuxer([mkvmerge, ffmpeg], { signal: controller.signal })).rejects.toBeInstanceOf(
            ProcessAbortError,
        );
    });
});
