import { MATROSKA_CONTAINER, MediaContainer, MP4_CONTAINER } from "../media_container";
import { ExecutableRunner, SystemExecutableRunner } from "./executable_runner";
import { Muxer, MuxRequest } from "./types";

export type FFmpegOutputFormat = "mp4" | "mkv";

class ConfigurableFFmpegMuxer implements Muxer {
    readonly name = "ffmpeg";
    readonly outputContainer: MediaContainer;
    readonly preservesTimestamps: boolean;

    constructor(
        private readonly runner: ExecutableRunner,
        format: FFmpegOutputFormat = "mp4",
    ) {
        this.outputContainer = format === "mkv" ? MATROSKA_CONTAINER : MP4_CONTAINER;
        this.preservesTimestamps = format === "mkv";
    }

    isAvailable(signal?: AbortSignal): Promise<boolean> {
        return this.runner.isAvailable("ffmpeg", ["-version"], signal ? { signal } : undefined);
    }

    mux(request: MuxRequest): Promise<void> {
        const inputs = request.inputs.flatMap((input) => ["-i", input.inputPath]);
        const matroska = this.outputContainer === MATROSKA_CONTAINER;
        const mappings = request.inputs.flatMap(({ mediaTrack }, index) => {
            if (!matroska) {
                return ["-map", `${index}`];
            }
            // A selected primary resource can carry both audio and video, plus data streams such as timed ID3.
            return mediaTrack.type === "subtitle"
                ? ["-map", `${index}:s:0`]
                : ["-map", `${index}:v?`, "-map", `${index}:a?`];
        });
        const subtitleOptions = request.inputs
            .map(({ mediaTrack }) => mediaTrack)
            .filter((track) => track.type === "subtitle")
            .flatMap((track, index) => {
                const metadata = `-metadata:s:s:${index}`;
                const disposition = [track.isDefault ? "default" : "", track.isForced ? "forced" : ""]
                    .filter(Boolean)
                    .join("+");
                return [
                    ...(track.name ? [metadata, `title=${track.name}`] : []),
                    ...(track.language ? [metadata, `language=${track.language}`] : []),
                    `-disposition:s:${index}`,
                    disposition || "0",
                ];
            });
        const runOptions =
            request.signal !== undefined || request.timeoutMs !== undefined
                ? {
                      ...(request.signal ? { signal: request.signal } : {}),
                      ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
                  }
                : undefined;
        return this.runner.run(
            "ffmpeg",
            [
                "-nostdin",
                "-hide_banner",
                "-loglevel",
                "error",
                "-n",
                ...(this.preservesTimestamps ? ["-copyts"] : []),
                ...inputs,
                ...mappings,
                "-c",
                "copy",
                ...(matroska
                    ? [...subtitleOptions, "-avoid_negative_ts", "disabled", "-f", "matroska"]
                    : ["-movflags", "+faststart"]),
                request.outputPath,
            ],
            runOptions,
        );
    }
}

/** Internal factory allowing tests to inject a custom ExecutableRunner without exposing it in public constructors. */
export function createFFmpegMuxer(runner: ExecutableRunner, format: FFmpegOutputFormat = "mp4"): Muxer {
    return new ConfigurableFFmpegMuxer(runner, format);
}

export class FFmpegMuxer implements Muxer {
    private readonly delegate: Muxer;
    readonly name = "ffmpeg";
    readonly outputContainer: MediaContainer;
    readonly preservesTimestamps: boolean;

    constructor(format: FFmpegOutputFormat = "mp4") {
        const delegate = new ConfigurableFFmpegMuxer(new SystemExecutableRunner(), format);
        this.delegate = delegate;
        this.outputContainer = delegate.outputContainer;
        this.preservesTimestamps = delegate.preservesTimestamps;
    }

    isAvailable(signal?: AbortSignal): Promise<boolean> {
        return this.delegate.isAvailable(signal);
    }

    mux(request: MuxRequest): Promise<void> {
        return this.delegate.mux(request);
    }
}
