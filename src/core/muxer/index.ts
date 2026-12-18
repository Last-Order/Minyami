import { ProcessAbortError } from "@/utils/process";
import { FFmpegMuxer } from "./ffmpeg";
import { MkvmergeMuxer } from "./mkvmerge";
import { Muxer } from "./types";

export interface SelectAvailableMuxerOptions {
    readonly preserveTimestamps?: boolean;
    readonly signal?: AbortSignal;
}

/** For unconstrained output, prefer mkvmerge for MKV, then FFmpeg for MP4. */
export function createDefaultMuxers(): readonly Muxer[] {
    return [new MkvmergeMuxer(), new FFmpegMuxer(), new FFmpegMuxer("mkv")];
}

export async function selectAvailableMuxer(
    candidates: readonly Muxer[],
    options: SelectAvailableMuxerOptions = {},
): Promise<Muxer | undefined> {
    const { preserveTimestamps = false, signal } = options;
    for (const muxer of candidates) {
        if (signal?.aborted) {
            throw new ProcessAbortError(muxer.name, { cause: signal.reason });
        }
        if (preserveTimestamps && !muxer.preservesTimestamps) {
            continue;
        }
        try {
            if (await muxer.isAvailable(signal)) {
                return muxer;
            }
        } catch (error) {
            if (signal?.aborted || error instanceof ProcessAbortError) {
                throw error;
            }
            // A broken availability probe is equivalent to an unavailable optional tool.
        }
    }
    return undefined;
}

export { FFmpegMuxer } from "./ffmpeg";
export type { FFmpegOutputFormat } from "./ffmpeg";
export { MkvmergeMuxer } from "./mkvmerge";
export type { Muxer, MuxInput, MuxRequest } from "./types";
