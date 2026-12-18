import prompts from "prompts";
import { selectDefaultStream } from "@/core/source/default_stream_selector";
import {
    AudioTrack,
    MediaTrack,
    StreamCatalog,
    StreamOption,
    SubtitleTrack,
    TrackSelection,
    VideoTrack,
} from "@/core/source/stream_selection";
import logger from "@/utils/log";

interface StreamOptionChoice {
    readonly title: string;
    readonly value: StreamOption;
}

interface VideoChoiceValue {
    readonly option: StreamOption;
    readonly track: VideoTrack;
}

interface VideoChoice {
    readonly title: string;
    readonly value: VideoChoiceValue;
}

interface AudioChoice {
    readonly title: string;
    readonly value: AudioTrack;
    readonly selected: boolean;
}

export interface InteractiveStreamSelectionOptions {
    /** Reason subtitle selection is unavailable for this invocation (for example `--slice` or `--no-merge`). */
    readonly skipSubtitlesReason?: string;
}

const TRACK_DETAIL_SEPARATOR = " · ";

/** Selects tracks through the CLI while preserving source-defined compatibility boundaries. */
export async function selectStreamInteractively(
    catalog: StreamCatalog,
    options?: InteractiveStreamSelectionOptions,
): Promise<TrackSelection | undefined> {
    const defaultSelection = selectDefaultStream(catalog);
    if (!defaultSelection) {
        return undefined;
    }

    const skipSubtitlesReason = options?.skipSubtitlesReason;
    const videoChoices = createVideoChoices(catalog);

    // Resolve unambiguous cases before requiring an interactive TTY.
    let singleChoice: { option: StreamOption; selection: TrackSelection } | undefined;
    if (videoChoices.length === 0 && catalog.options.length === 1) {
        singleChoice = { option: catalog.options[0], selection: defaultSelection };
    } else if (
        videoChoices.length === 1 &&
        !videoChoices[0].value.option.tracks.some((track) => track.type === "audio")
    ) {
        singleChoice = { option: videoChoices[0].value.option, selection: [videoChoices[0].value.track] };
    }
    if (singleChoice) {
        const hasSubtitles = singleChoice.option.tracks.some((track) => track.type === "subtitle");
        if (!hasSubtitles) {
            return singleChoice.selection;
        }
        if (skipSubtitlesReason) {
            logger.warning(`Skipping subtitle selection because ${skipSubtitlesReason}.`);
            return singleChoice.selection;
        }
    }

    if (!process.stdin.isTTY || !process.stdout.isTTY) {
        logger.warning("Interactive stream selection is unavailable. Selecting the highest-bandwidth option.");
        return defaultSelection;
    }

    if (videoChoices.length === 0) {
        let option: StreamOption | undefined = catalog.options[0];
        if (catalog.options.length > 1) {
            const response = await prompts({
                type: "select",
                name: "option",
                message: "Select an audio track",
                choices: createStreamOptionChoices(catalog),
                initial: 0,
            });
            option = response.option as StreamOption | undefined;
        }
        if (!option) {
            return undefined;
        }
        const nonSubtitleTracks = option.tracks.filter((track) => track.type !== "subtitle");
        return selectSubtitles(option, nonSubtitleTracks, skipSubtitlesReason);
    }

    let selectedVideo: VideoChoiceValue | undefined = videoChoices[0].value;
    if (videoChoices.length > 1) {
        const response = await prompts({
            type: "select",
            name: "video",
            message: "Select a video track",
            choices: videoChoices,
            initial: 0,
        });
        selectedVideo = response.video as VideoChoiceValue | undefined;
    }
    if (!selectedVideo) {
        return undefined;
    }

    const audioChoices = createAudioChoices(selectedVideo.option);
    if (audioChoices.length === 0) {
        return selectSubtitles(selectedVideo.option, [selectedVideo.track], skipSubtitlesReason);
    }

    // Derived from the selected option so audio selection cannot cross a manifest compatibility boundary.
    const audioResponse = await prompts({
        type: "multiselect",
        name: "audio",
        message: "Select audio tracks",
        choices: audioChoices,
    });
    const selectedAudios = audioResponse.audio as readonly AudioTrack[] | undefined;
    if (selectedAudios === undefined) {
        return undefined;
    }

    const selectedAudioSet = new Set(selectedAudios);
    const orderedAudios = audioChoices
        .filter((choice) => selectedAudioSet.has(choice.value))
        .map((choice) => choice.value);
    return selectSubtitles(selectedVideo.option, [selectedVideo.track, ...orderedAudios], skipSubtitlesReason);
}

async function selectSubtitles(
    option: StreamOption,
    tracks: readonly MediaTrack[],
    skipSubtitlesReason?: string,
): Promise<TrackSelection | undefined> {
    const subtitles = option.tracks.filter((track): track is SubtitleTrack => track.type === "subtitle");
    if (subtitles.length === 0) {
        return toTrackSelection(tracks);
    }
    if (skipSubtitlesReason) {
        logger.warning(`Skipping subtitle selection because ${skipSubtitlesReason}.`);
        return toTrackSelection(tracks);
    }

    const response = await prompts({
        type: "multiselect",
        name: "subtitles",
        message: "Select subtitle tracks",
        choices: subtitles.map((track) => ({
            title: formatSubtitleTrack(track),
            value: track,
            selected: true,
        })),
    });
    const selected = response.subtitles as readonly SubtitleTrack[] | undefined;
    if (selected === undefined) {
        return undefined;
    }

    const selectedSet = new Set(selected);
    return toTrackSelection([...tracks, ...subtitles.filter((track) => selectedSet.has(track))]);
}

function toTrackSelection(tracks: readonly MediaTrack[]): TrackSelection | undefined {
    const [first, ...rest] = tracks;
    return first ? [first, ...rest] : undefined;
}

function createVideoChoices(catalog: StreamCatalog): VideoChoice[] {
    return catalog.options
        .flatMap((option) =>
            option.tracks
                .filter((track): track is VideoTrack => track.type === "video")
                .map((track) => ({ option, track })),
        )
        .toSorted((a, b) => effectiveBandwidth(b.option) - effectiveBandwidth(a.option))
        .map((value) => {
            const details = [`video: ${formatVideoTrack(value.track)}`];
            if (value.option.bandwidth !== undefined) {
                details.push(`${(value.option.bandwidth / 1_000_000).toFixed(2)} Mbps`);
            }
            return { title: details.join(TRACK_DETAIL_SEPARATOR), value };
        });
}

function createAudioChoices(option: StreamOption): AudioChoice[] {
    const tracks = option.tracks.filter((track): track is AudioTrack => track.type === "audio");
    const declaredDefaultIndex = tracks.findIndex((track) => track.isDefault);
    const selectedIndex = declaredDefaultIndex >= 0 ? declaredDefaultIndex : 0;
    return tracks.map((track, index) => ({
        title: formatAudioTrack(track),
        value: track,
        // Keep pressing Enter compatible with the old single-select default while allowing users to toggle more tracks.
        selected: index === selectedIndex,
    }));
}

function createStreamOptionChoices(catalog: StreamCatalog): StreamOptionChoice[] {
    return catalog.options
        .toSorted((a, b) => effectiveBandwidth(b) - effectiveBandwidth(a))
        .map((option) => ({
            title: formatStreamOption(option),
            value: option,
        }));
}

function effectiveBandwidth(option: StreamOption): number {
    if (option.bandwidth !== undefined) {
        return option.bandwidth;
    }
    return option.tracks.reduce((total, track: MediaTrack) => total + (track.bandwidth ?? 0), 0);
}

function formatStreamOption(option: StreamOption): string {
    const videos = option.tracks.filter((track): track is VideoTrack => track.type === "video");
    const audios = option.tracks.filter((track): track is AudioTrack => track.type === "audio");
    const details: string[] = [];

    if (videos.length > 0) {
        details.push(`video: ${videos.map(formatVideoTrack).join(", ")}`);
    }
    if (audios.length > 0) {
        details.push(`audio: ${audios.map(formatAudioTrack).join(", ")}`);
    }
    if (option.bandwidth !== undefined) {
        details.push(`${(option.bandwidth / 1_000_000).toFixed(2)} Mbps`);
    }
    return details.join(" | ");
}

function formatVideoTrack(track: VideoTrack): string {
    const resolutionOrName =
        track.width !== undefined && track.height !== undefined
            ? `${track.width}x${track.height}`
            : track.name || track.id;
    const details = [resolutionOrName];
    if (track.frameRate !== undefined) {
        details.push(`${track.frameRate} fps`);
    }
    if (track.codecs?.length) {
        details.push(track.codecs.join(","));
    }
    return details.join(TRACK_DETAIL_SEPARATOR);
}

function formatAudioTrack(track: AudioTrack): string {
    const label = track.name || track.language || track.id;
    const details = [track.language && track.language !== label ? `${label} (${track.language})` : label];
    if (track.channels !== undefined) {
        details.push(`${track.channels} ch`);
    }
    if (track.codecs?.length) {
        details.push(track.codecs.join(","));
    }
    if (track.bandwidth !== undefined) {
        details.push(`${(track.bandwidth / 1_000).toFixed(0)} kbps`);
    }
    return details.join(TRACK_DETAIL_SEPARATOR);
}

function formatSubtitleTrack(track: SubtitleTrack): string {
    const label = track.name || track.language || track.id;
    const primary = track.language && track.language !== label ? `${label} (${track.language})` : label;
    return [primary, track.role, track.isDefault ? "Default" : undefined, track.isForced ? "Forced" : undefined]
        .filter(Boolean)
        .join(TRACK_DETAIL_SEPARATOR);
}
