import { getAbortSignal, iterateWithAbortSignal, runWithAbortSignal } from "@/utils/abort";
import logger from "@/utils/log";
import { AAC_CONTAINER } from "../../media_container";
import { selectDefaultStream } from "../default_stream_selector";
import { mergeAsyncIterables } from "../merge_async_iterables";
import { MediaTrack, TrackSelection, validateTrackSelection } from "../stream_selection";
import { DownloadSource, DownloadSourceContext, DownloadTrackId, SourceBatch, SourceMetadata } from "../types";
import { HLSMediaPlaylistCursor } from "./playlist/cursor";
import { PlaylistLoader } from "./playlist/loader";
import { HLSMediaPlaylist, HLSPlaylistKind } from "./playlist/parser";
import { createHLSStreamCatalogPlan } from "./stream_catalog";
import { HLSSourceOptions, HLSStreamCatalogPlan } from "./types";

interface SelectedHLSMediaTrack {
    readonly sourceTrackId: DownloadTrackId;
    readonly mediaTrack: MediaTrack;
    readonly sourcePath: string;
    readonly initialPlaylist?: HLSMediaPlaylist;
    readonly parentVariables?: Readonly<Record<string, string>>;
}

/** Resolves HLS manifests into protocol-neutral selected tracks and per-playlist cursors. */
export class HLSSource implements DownloadSource {
    readonly continuous: boolean;
    private loader?: PlaylistLoader;
    private cursors: readonly HLSMediaPlaylistCursor[] = [];
    private prepared = false;
    private cancelled = false;

    constructor(
        readonly sourcePath: string,
        private readonly options: HLSSourceOptions,
    ) {
        this.continuous = options.mode === "follow";
    }

    prepare(context: DownloadSourceContext, signal: AbortSignal): Promise<SourceMetadata> {
        return runWithAbortSignal(signal, () => this.prepareWithContext(context));
    }

    discover(context: DownloadSourceContext, signal: AbortSignal): AsyncIterable<SourceBatch> {
        return iterateWithAbortSignal(signal, () => this.discoverWithContext(context));
    }

    private async prepareWithContext(context: DownloadSourceContext): Promise<SourceMetadata> {
        if (this.prepared) {
            throw new Error("This HLS source has already been prepared.");
        }
        if (!this.sourcePath) {
            throw new Error("Missing HLS source path.");
        }
        throwIfAborted();
        this.loader = new PlaylistLoader(context.http);
        const selectedTracks = await this.selectMediaTracks();
        if (!selectedTracks) {
            this.cancelled = true;
            this.prepared = true;
            return { cancelled: true };
        }
        const orderedTracks = [
            ...selectedTracks.filter(({ mediaTrack }) => mediaTrack.type !== "subtitle"),
            ...selectedTracks.filter(({ mediaTrack }) => mediaTrack.type === "subtitle"),
        ];
        const hasSubtitles = orderedTracks.some(({ mediaTrack }) => mediaTrack.type === "subtitle");
        if (hasSubtitles && this.options.slice) {
            throw new Error(
                "HLS subtitle muxing requires a full download. Disable time slicing or deselect the subtitles.",
            );
        }

        // Each selected Media Playlist owns independent sequence/dedup state even when tracks share one master.
        this.cursors = await Promise.all(
            orderedTracks.map(async (selected) => {
                const playlist = selected.initialPlaylist ?? (await this.loadSelectedMediaPlaylist(selected));
                if (hasSubtitles && playlist.hasDiscontinuity) {
                    throw new Error("HLS subtitle muxing requires media playlists without timeline discontinuities.");
                }
                return new HLSMediaPlaylistCursor({
                    id: selected.sourceTrackId,
                    mediaTrack: selected.mediaTrack,
                    sourcePath: selected.sourcePath,
                    mode: this.options.mode,
                    initialPlaylist: playlist,
                    parentVariables: selected.parentVariables,
                    loader: this.loader!,
                    slice: this.options.slice,
                    explicitKeys: this.options.explicitKeys ?? [],
                });
            }),
        );
        // All cursors resolve keys before any track metadata is published to the downloader.
        const preparedTracks = await Promise.all(this.cursors.map((cursor) => cursor.prepare(context)));
        if (hasSubtitles && preparedTracks.some(({ container }) => container === AAC_CONTAINER)) {
            throw new Error("HLS subtitle muxing requires MPEG-TS or fMP4 audio and video tracks.");
        }
        const container = preparedTracks[0].container;
        this.prepared = true;
        return { container, tracks: preparedTracks.map((prepared) => prepared.track) };
    }

    private async *discoverWithContext(context: DownloadSourceContext): AsyncIterable<SourceBatch> {
        if (!this.prepared) {
            throw new Error("HLS source must be prepared before discovering items.");
        }
        if (this.cancelled) {
            return;
        }

        const signal = getAbortSignal();
        const discoveryAbort = new AbortController();
        const onAbort = () => discoveryAbort.abort();
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) {
            discoveryAbort.abort();
        }
        try {
            yield* iterateWithAbortSignal(discoveryAbort.signal, () => {
                const discoveries = this.cursors.map((cursor) => cursor.discover(context));
                // A failing rendition cancels its siblings so the downloader never finalizes a partial track set.
                return mergeAsyncIterables(discoveries, () => discoveryAbort.abort());
            });
        } finally {
            discoveryAbort.abort();
            signal.removeEventListener("abort", onAbort);
        }
    }

    private async selectMediaTracks(): Promise<readonly SelectedHLSMediaTrack[] | undefined> {
        const loaded = await this.loader!.load(this.sourcePath, {
            timeout: 60000,
        });
        throwIfAborted();
        if (loaded.kind === HLSPlaylistKind.Media) {
            // A direct Media Playlist has one synthetic track because no master metadata supplies an identity.
            const mediaTrack = Object.freeze<MediaTrack>({ id: "main", type: "video" });
            return [
                {
                    sourceTrackId: "main",
                    mediaTrack,
                    sourcePath: this.sourcePath,
                    initialPlaylist: loaded,
                },
            ];
        }
        const plan = createHLSStreamCatalogPlan(loaded, !this.continuous);
        const selection = await this.selectTracks(plan);
        throwIfAborted();
        if (!selection) {
            return undefined;
        }

        logger.info(`Master playlist input detected. Selected ${selection.length} media track(s).`);
        logger.debug(`Selected tracks: ${selection.map((track) => track.id).join(", ")}`);
        return selection.map((track) => {
            const mediaPlan = plan.mediaTracks.get(track)!;
            return {
                sourceTrackId: mediaPlan.sourceTrackId,
                mediaTrack: track,
                sourcePath: mediaPlan.sourcePath,
                parentVariables: loaded.variables,
            };
        });
    }

    private async selectTracks(plan: HLSStreamCatalogPlan): Promise<TrackSelection | undefined> {
        const selection = await (this.options.streamSelector ?? selectDefaultStream)(plan.catalog);
        if (!selection) {
            return undefined;
        }
        return validateTrackSelection(plan.catalog, selection);
    }

    private async loadSelectedMediaPlaylist(selected: SelectedHLSMediaTrack): Promise<HLSMediaPlaylist> {
        const playlist = await this.loader!.load(selected.sourcePath, {
            timeout: 60000,
            parentVariables: selected.parentVariables,
        });
        if (playlist.kind === HLSPlaylistKind.Master) {
            throw new Error(`Selected HLS track ${selected.sourcePath} points to another master playlist.`);
        }
        return playlist;
    }
}

export function createHLSSource(sourcePath: string, options: HLSSourceOptions): HLSSource {
    return new HLSSource(sourcePath, options);
}

function throwIfAborted(): void {
    if (getAbortSignal().aborted) {
        throw new Error("Source preparation was aborted.");
    }
}
