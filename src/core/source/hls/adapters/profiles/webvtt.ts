import { WEBVTT_CONTAINER } from "@/core/media_container";
import { createHLSKeyResolver } from "@/core/source/hls/key_resolver";
import {
    HLSInitializationSegment,
    HLSMediaPlaylist,
    HLSMediaSegment,
    HLSSegmentKind,
} from "@/core/source/hls/playlist/parser";
import { DownloadOutputTransform, DownloadSourceHttpClient } from "@/core/source/types";
import { probeSegmentPrefix } from "./probe";
import { toAes128DownloadItem } from "./single_file";
import { HLSProfileAdapter } from "./types";

const UNSUPPORTED_SUBTITLE_FORMAT = "Unsupported HLS subtitle format. Only WebVTT subtitles are supported.";
const WEBVTT_EXTENSIONS = new Set(["vtt", "webvtt"]);
const UNSUPPORTED_SUBTITLE_EXTENSIONS = new Set([
    "aac",
    "ass",
    "cmfa",
    "cmft",
    "cmfv",
    "dfxp",
    "imsc",
    "m2ts",
    "m4a",
    "m4s",
    "m4v",
    "mp4",
    "srt",
    "ssa",
    "ts",
    "ttml",
    "xml",
]);

export const webVttHLSProfile: HLSProfileAdapter = {
    id: "webvtt",
    prepare: async ({ playlist, explicitKeys, http }) => {
        await validateWebVttPlaylist(playlist, http);
        const keys = createHLSKeyResolver(explicitKeys, http);
        return {
            id: "webvtt",
            container: WEBVTT_CONTAINER,
            ensureKeys: async (candidate, context) => {
                if (candidate.segments.some((segment) => segment.encryption?.method === "SAMPLE-AES")) {
                    throw new Error("SAMPLE-AES is not supported for HLS WebVTT subtitles.");
                }
                await keys.ensure(candidate, context);
            },
            toDownloadItem: toAes128DownloadItem,
            createOutputTransform: createWebVttOutputTransform,
        };
    },
};

const TIMESTAMP = /^(?:(\d{2,}):)?(\d{2}):(\d{2})\.(\d{3})$/;
const CUE_TIMING = /^(\S+)[ \t]+-->[ \t]+(\S+)([ \t].*)?$/;
const INLINE_TIMESTAMP = /<((?:\d{2,}:)?\d{2}:\d{2}\.\d{3})>/g;
const WEBVTT = /^WEBVTT(?:[ \t].*)?$/;

async function validateWebVttPlaylist(playlist: HLSMediaPlaylist, http: DownloadSourceHttpClient): Promise<void> {
    if (playlist.segments.length === 0) {
        return;
    }
    let hasWebVttExtension = false;
    for (const segment of playlist.segments) {
        const extension = urlExtension(segment.url);
        if (!extension) {
            continue;
        }
        if (UNSUPPORTED_SUBTITLE_EXTENSIONS.has(extension)) {
            throw new Error(UNSUPPORTED_SUBTITLE_FORMAT);
        }
        if (WEBVTT_EXTENSIONS.has(extension)) {
            hasWebVttExtension = true;
        }
    }
    if (hasWebVttExtension) {
        return;
    }

    // Opaque URLs give no extension evidence, so probe the header-bearing segment before media downloads begin.
    const initializations = playlist.segments.filter(
        (segment): segment is HLSInitializationSegment => segment.kind === HLSSegmentKind.Initialization,
    );
    const media = playlist.segments.filter(
        (segment): segment is HLSMediaSegment => segment.kind === HLSSegmentKind.Media,
    );
    const candidate =
        initializations.length > 0
            ? (initializations.find((segment) => segment.initializationId === media[0]?.initializationId) ??
              initializations[0])
            : media.find((segment) => !segment.encryption);
    if (!candidate || candidate.encryption) {
        // Whole-segment AES-128 hides the header until decryption; SAMPLE-AES is rejected during key preparation.
        return;
    }
    const prefix = await probeSegmentPrefix(candidate, http);
    if (!hasWebVttSignature(prefix)) {
        throw new Error(UNSUPPORTED_SUBTITLE_FORMAT);
    }
}

function urlExtension(url: string): string | undefined {
    const pathname = new URL(url).pathname;
    const filename = pathname.slice(pathname.lastIndexOf("/") + 1);
    const dot = filename.lastIndexOf(".");
    return dot > 0 ? filename.slice(dot + 1).toLowerCase() : undefined;
}

function hasWebVttSignature(data: Buffer): boolean {
    const firstLine = data
        .toString("utf8")
        .replace(/^\uFEFF/, "")
        .replace(/^(?:[ \t]*\r?\n)+/, "")
        .split(/\r\n?|\n/, 1)[0];
    return WEBVTT.test(firstLine);
}

function timestampMs(value: string): number {
    const match = TIMESTAMP.exec(value);
    if (!match || Number(match[2]) >= 60 || Number(match[3]) >= 60) {
        throw new Error(`Invalid WebVTT timestamp: ${value}.`);
    }
    const milliseconds = ((Number(match[1] ?? 0) * 60 + Number(match[2])) * 60 + Number(match[3])) * 1000;
    if (!Number.isSafeInteger(milliseconds + Number(match[4]))) {
        throw new Error(`WebVTT timestamp is out of range: ${value}.`);
    }
    return milliseconds + Number(match[4]);
}

function formatTimestamp(milliseconds: number): string {
    const hours = Math.floor(milliseconds / 3600000);
    const minutes = Math.floor(milliseconds / 60000) % 60;
    const seconds = Math.floor(milliseconds / 1000) % 60;
    const time = [hours, minutes, seconds].map((part) => String(part).padStart(2, "0")).join(":");
    return `${time}.${String(milliseconds % 1000).padStart(3, "0")}`;
}

function splitWebVtt(data: Buffer): { header?: string; blocks: string[] } {
    const text = data
        .toString("utf8")
        .replace(/^\uFEFF/, "")
        .replace(/\r\n?/g, "\n")
        .replace(/^(?:[ \t]*\n)+/, "")
        .trimEnd();
    const blocks = text ? text.split(/\n(?:[ \t]*\n)+/) : [];
    if (blocks.length && WEBVTT.test(blocks[0].split("\n")[0])) {
        return { header: blocks[0], blocks: blocks.slice(1) };
    }
    return { blocks };
}

function timestampOffsetMs(header: string): number {
    const map = header.split("\n").find((line) => line.trimStart().startsWith("X-TIMESTAMP-MAP="));
    if (!map) {
        return 0;
    }
    const values = map
        .trim()
        .slice("X-TIMESTAMP-MAP=".length)
        .split(",")
        .map((value) => value.trim());
    const local = values
        .find((value) => value.startsWith("LOCAL:"))
        ?.slice("LOCAL:".length)
        .trim();
    const mpegTs = values
        .find((value) => value.startsWith("MPEGTS:"))
        ?.slice("MPEGTS:".length)
        .trim();
    if (!local || !mpegTs || !/^\d+$/.test(mpegTs) || !Number.isSafeInteger(Number(mpegTs))) {
        throw new Error("Invalid WebVTT X-TIMESTAMP-MAP.");
    }
    return Number(mpegTs) / 90 - timestampMs(local);
}

interface CueInterval {
    readonly start: number;
    readonly end: number;
}

function hasMatchingCue(
    cues: ReadonlyMap<string, readonly CueInterval[]>,
    key: string,
    start: number,
    end: number,
): boolean {
    return (
        cues.get(key)?.some((interval) => Math.abs(interval.start - start) <= 1 && Math.abs(interval.end - end) <= 1) ??
        false
    );
}

function recordCue(cues: Map<string, CueInterval[]>, key: string, start: number, end: number): void {
    const intervals = cues.get(key);
    if (intervals) {
        intervals.push({ start, end });
    } else {
        cues.set(key, [{ start, end }]);
    }
}

/** A VOD track uses one media timeline. Its time origin stays shared with the audio and video mux inputs. */
export function createWebVttOutputTransform(): DownloadOutputTransform {
    let headerWritten = false;
    let previousCues = new Map<string, CueInterval[]>();

    return (data, prefixes) => {
        const initialization = prefixes[0] ? splitWebVtt(prefixes[0]) : undefined;
        const segment = splitWebVtt(data);
        const header = segment.header ?? initialization?.header;
        if (!header) {
            throw new Error("Expected a WebVTT header in the subtitle segment or its EXT-X-MAP.");
        }
        const offset = timestampOffsetMs(header);
        const newCues = new Map<string, CueInterval[]>();
        const cues: string[] = [];
        for (const block of [...(initialization?.blocks ?? []), ...segment.blocks]) {
            // Strip non-cue blocks: FFmpeg's WebVTT demuxer stops reading cues upon encountering
            // STYLE/REGION blocks in some releases, and HLS segments may introduce them mid-stream.
            if (/^(?:NOTE|STYLE|REGION)(?:[ \t\n]|$)/.test(block)) {
                continue;
            }
            const lines = block.split("\n");
            const index = lines[0].includes("-->") ? 0 : 1;
            const timing = CUE_TIMING.exec(lines[index] ?? "");
            if (!timing) {
                throw new Error("Invalid WebVTT cue in subtitle segment.");
            }
            const start = timestampMs(timing[1]);
            const end = timestampMs(timing[2]);
            if (end < start) {
                throw new Error("WebVTT cue end time must not precede its start time.");
            }
            if (end === start) {
                continue;
            }
            const mappedStart = Math.max(0, Math.round(start + offset));
            const mappedEnd = Math.round(end + offset);
            if (mappedEnd <= mappedStart) {
                continue;
            }
            const settings = timing[3] ?? "";
            lines[index] = `${formatTimestamp(mappedStart)} --> ${formatTimestamp(mappedEnd)}${settings}`;
            for (let lineIndex = index + 1; lineIndex < lines.length; lineIndex++) {
                lines[lineIndex] = lines[lineIndex].replace(INLINE_TIMESTAMP, (_, value: string) => {
                    const timestamp = Math.round(timestampMs(value) + offset);
                    return timestamp > mappedStart && timestamp < mappedEnd ? `<${formatTimestamp(timestamp)}>` : "";
                });
            }
            // Deduplicate by settings, payload, and mapped interval (with 1ms rounding tolerance) rather than
            // cue identifier, because HLS packagers frequently renumber cue IDs per segment.
            const key = `${settings}\0${lines.slice(index + 1).join("\n")}`;
            if (
                !hasMatchingCue(previousCues, key, mappedStart, mappedEnd) &&
                !hasMatchingCue(newCues, key, mappedStart, mappedEnd)
            ) {
                cues.push(lines.join("\n"));
            }
            recordCue(newCues, key, mappedStart, mappedEnd);
        }
        // A cue crossing a boundary may appear with the same full interval in both fragments.
        previousCues = newCues;
        if (!headerWritten) {
            headerWritten = true;
            return Buffer.from(["WEBVTT", ...cues, ""].join("\n\n"));
        }
        return Buffer.from(cues.length ? [...cues, ""].join("\n\n") : "");
    };
}
