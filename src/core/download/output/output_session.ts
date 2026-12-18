import { randomBytes } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { createContainerOutputPath, MATROSKA_CONTAINER, MediaContainer } from "@/core/media_container";
import { Muxer, MuxInput, selectAvailableMuxer } from "@/core/muxer";
import { MediaTrack } from "@/core/source/stream_selection";
import { DownloadTrackId, SourceTrack } from "@/core/source/types";
import { getOptionalAbortSignal } from "@/utils/abort";
import logger from "@/utils/log";
import { TrackArtifact } from "../controller";
import { DownloadTask } from "../execution/task";
import FileConcentrator from "./file_concentrator";
import { publishOutput } from "./publish_output";
import { TASK_METADATA_FILENAME, TaskMetadata, writeTaskMetadata } from "./task_metadata";

export interface OutputSessionConfig {
    readonly tempPath: string;
    readonly outputBasePath: string;
    readonly noMerge: boolean;
    readonly keepTemporaryFiles: boolean;
    readonly muxers: readonly Muxer[];
}

export interface OutputTrackSnapshot {
    readonly id: DownloadTrackId;
    readonly mediaTrack: MediaTrack;
    readonly sourcePath: string;
    readonly plannedOutputPath: string;
    readonly outputPaths: readonly string[];
}

interface OutputTrack {
    readonly metadata: SourceTrack;
    readonly tempPath: string;
    readonly plannedOutputPath: string;
    readonly writer?: FileConcentrator;
    outputPaths: string[];
}

/** Owns temporary storage and finalized artifacts, but no task or lifecycle accounting. */
export class OutputSession {
    tempPath: string;
    readonly outputBasePath: string;

    private readonly tracks = new Map<DownloadTrackId, OutputTrack>();
    private readonly abortController = new AbortController();
    private requiredMuxer?: Muxer;
    private muxedOutputPath?: string;

    constructor(readonly config: OutputSessionConfig) {
        this.tempPath = config.tempPath;
        this.outputBasePath = config.outputBasePath;
    }

    async allocateWorkspace(): Promise<void> {
        this.validateTemporaryBasePath();
        this.tempPath = path.resolve(this.tempPath, `minyami_${Date.now()}_${randomBytes(4).toString("hex")}`);
        fs.mkdirSync(this.tempPath);
    }

    writeTaskMetadata(metadata: TaskMetadata): void {
        writeTaskMetadata(path.resolve(this.tempPath, TASK_METADATA_FILENAME), metadata);
    }

    async configureTracks(metadata: readonly SourceTrack[], container: MediaContainer): Promise<void> {
        for (const track of metadata) {
            const trackTempPath = path.resolve(this.tempPath, track.id);
            const plannedOutputPath = this.createTrackOutputPath(track, metadata.length, container);
            this.tracks.set(track.id, {
                metadata: track,
                tempPath: trackTempPath,
                plannedOutputPath,
                writer: this.config.noMerge
                    ? undefined
                    : new FileConcentrator({
                          outputPath: path.join(this.tempPath, path.basename(plannedOutputPath)),
                          deleteAfterWritten: !this.config.keepTemporaryFiles,
                          createOutputTransform: track.createOutputTransform,
                      }),
                outputPaths: [],
            });
        }
        // Publish the complete output plan before validation and filesystem creation for failure snapshots.
        if (metadata.some(({ mediaTrack }) => mediaTrack.type === "subtitle")) {
            if (this.config.noMerge) {
                throw new Error(
                    "Selected subtitle tracks require MKV muxing. Enable merging or deselect the subtitles.",
                );
            }
            if (!metadata.some(({ mediaTrack }) => mediaTrack.type !== "subtitle")) {
                throw new Error("Select an audio or video track to mux with the selected subtitles.");
            }
            // Verify muxer availability before downloading media so subtitle sessions fail fast.
            this.requiredMuxer = await this.selectRequiredMuxer(MATROSKA_CONTAINER, this.resolveSignal());
        }
        for (const track of this.tracks.values()) {
            fs.mkdirSync(track.tempPath);
        }
    }

    getTrackTempPath(trackId: DownloadTrackId): string {
        return this.getTrack(trackId).tempPath;
    }

    markTaskReady(task: DownloadTask, outputPath: string): void {
        this.getTrack(task.trackId).writer?.markTaskReady({
            filePath: outputPath,
            index: task.trackIndex,
            output: task.item.output,
        });
    }

    markTaskDropped(task: DownloadTask): void {
        this.getTrack(task.trackId).writer?.markTaskDropped(task.trackIndex);
    }

    async finalize(expectedTaskCounts: ReadonlyMap<DownloadTrackId, number>): Promise<readonly TrackArtifact[]> {
        const effectiveSignal = this.resolveSignal();
        const errors: unknown[] = [];
        // Settle every track before reporting failure so no writer is left running behind a rejected session.
        await Promise.all(
            [...this.tracks.values()].map(async (track) => {
                try {
                    await track.writer!.waitAllFilesWritten(expectedTaskCounts.get(track.metadata.id)!);
                    track.outputPaths = track.writer!.getOutputFilePaths();
                } catch (error) {
                    errors.push(error);
                }
            }),
        );
        if (errors.length > 0) {
            throw errors[0];
        }
        if (effectiveSignal.aborted) {
            throw new Error("Output finalization was aborted.");
        }

        // Cross-track muxing starts only after every ordered writer has closed its immutable inputs.
        const artifacts = this.getTrackArtifacts();
        await this.muxTrackArtifacts(artifacts, effectiveSignal);
        if (effectiveSignal.aborted) {
            throw new Error("Output finalization was aborted.");
        }
        await this.publishOutputs();
        return this.getTrackArtifacts();
    }

    abort(): void {
        this.abortController.abort();
        for (const track of this.tracks.values()) {
            track.writer?.abort();
        }
    }

    getTrackSnapshots(): readonly OutputTrackSnapshot[] {
        return [...this.tracks.values()].map((track) => ({
            id: track.metadata.id,
            mediaTrack: track.metadata.mediaTrack,
            sourcePath: track.metadata.sourcePath,
            plannedOutputPath: track.plannedOutputPath,
            outputPaths: [...track.outputPaths],
        }));
    }

    getTrackArtifacts(): readonly TrackArtifact[] {
        return [...this.tracks.values()]
            .filter((track) => track.outputPaths.length > 0)
            .map((track) => ({
                trackId: track.metadata.id,
                mediaTrack: track.metadata.mediaTrack,
                sourcePath: track.metadata.sourcePath,
                outputPaths: [...track.outputPaths],
            }));
    }

    getOutputPaths(): string[] {
        if (this.muxedOutputPath) {
            return [this.muxedOutputPath];
        }
        return this.getTrackArtifacts().flatMap((artifact) => artifact.outputPaths);
    }

    cleanupEmptyWorkspace(): void {
        // Remove only provably empty directories; retained chunks and recovery data are never guessed away.
        for (const track of this.tracks.values()) {
            if (fs.existsSync(track.tempPath) && fs.readdirSync(track.tempPath).length === 0) {
                fs.rmdirSync(track.tempPath);
            }
        }
        const taskMetadataPath = path.resolve(this.tempPath, TASK_METADATA_FILENAME);
        if (
            fs.existsSync(taskMetadataPath) &&
            fs.readdirSync(this.tempPath).every((entry) => entry === TASK_METADATA_FILENAME)
        ) {
            // The recovery record is disposable only after every recoverable output has gone.
            fs.rmSync(taskMetadataPath);
        }
        if (fs.existsSync(this.tempPath) && fs.readdirSync(this.tempPath).length === 0) {
            fs.rmdirSync(this.tempPath);
        }
    }

    private createTrackOutputPath(track: SourceTrack, trackCount: number, sourceContainer: MediaContainer): string {
        return createContainerOutputPath(
            this.outputBasePath,
            track.container ?? sourceContainer,
            trackCount === 1 ? undefined : track.id,
        );
    }

    private async selectRequiredMuxer(container: MediaContainer, signal: AbortSignal): Promise<Muxer> {
        const candidates = this.config.muxers.filter(
            ({ outputContainer }) => outputContainer.extension === container.extension,
        );
        const muxer = await selectAvailableMuxer(candidates, { preserveTimestamps: true, signal });
        if (!muxer) {
            throw new Error(
                "MKV subtitle muxing requires FFmpeg on PATH or a configured MKV muxer that preserves timestamps.",
            );
        }
        return muxer;
    }

    private async muxTrackArtifacts(artifacts: readonly TrackArtifact[], signal: AbortSignal): Promise<void> {
        const requiredMuxer = this.requiredMuxer;
        const hasVideo = artifacts.some((artifact) => artifact.mediaTrack.type === "video");
        const hasAudio = artifacts.some((artifact) => artifact.mediaTrack.type === "audio");
        if (!requiredMuxer && (!hasVideo || !hasAudio)) {
            return;
        }
        if (requiredMuxer && artifacts.length !== this.tracks.size) {
            throw new Error("Cannot mux subtitles because a selected track produced no output.");
        }
        if (artifacts.some((artifact) => artifact.outputPaths.length !== 1)) {
            // Split runs do not carry enough timing information to pair cross-track gaps safely.
            if (requiredMuxer) {
                throw new Error("Cannot mux subtitles because a selected track was split into multiple output files.");
            }
            logger.warning("Skip muxing because at least one track was split into multiple output files.");
            return;
        }

        const muxer = requiredMuxer ?? (await selectAvailableMuxer(this.config.muxers, { signal }));
        if (!muxer) {
            logger.warning("No available muxer was found. Keep the independently merged track files.");
            return;
        }

        const inputs: MuxInput[] = artifacts.map((artifact) => ({
            trackId: artifact.trackId,
            mediaTrack: artifact.mediaTrack,
            inputPath: artifact.outputPaths[0],
        }));
        const outputPath = createContainerOutputPath(
            path.join(this.tempPath, path.basename(this.outputBasePath)),
            muxer.outputContainer,
        );
        logger.info(`Muxing tracks with ${muxer.name}...`);
        try {
            await muxer.mux({ inputs, outputPath, signal });
            if (signal.aborted) {
                throw new Error("Muxing was aborted.");
            }
            const output = await fs.promises.stat(outputPath).catch((error: NodeJS.ErrnoException) => {
                if (error.code === "ENOENT") {
                    return undefined;
                }
                throw error;
            });
            if (!output) {
                throw new Error(`Muxer ${muxer.name} did not create the requested output file: ${outputPath}`);
            }
            if (!output.isFile() || output.size === 0) {
                throw new Error(`Muxer ${muxer.name} did not create a non-empty output file: ${outputPath}`);
            }
        } catch (error) {
            // A failed or aborted container must not be published; per-track artifacts remain recoverable.
            await fs.promises.unlink(outputPath).catch(() => undefined);
            throw error;
        }
        this.muxedOutputPath = outputPath;
        await this.deleteMuxInputs(inputs);
    }

    private async deleteMuxInputs(inputs: readonly MuxInput[]): Promise<void> {
        for (const input of inputs) {
            try {
                await fs.promises.unlink(input.inputPath);
                const track = this.getTrack(input.trackId);
                // Snapshots expose only paths that still exist after successful mux cleanup.
                track.outputPaths = track.outputPaths.filter((outputPath) => outputPath !== input.inputPath);
            } catch {
                // Cleanup failure does not invalidate the already verified muxed container.
                logger.warning(`Failed to delete merged track file [${path.resolve(input.inputPath)}].`);
            }
        }
    }

    private async publishOutputs(): Promise<void> {
        const publish = (source: string) =>
            publishOutput(source, path.join(path.dirname(this.outputBasePath), path.basename(source)));
        // Update each path as it moves so even a later publication failure leaves an accurate recovery snapshot.
        if (this.muxedOutputPath) {
            this.muxedOutputPath = await publish(this.muxedOutputPath);
            // Undeletable mux inputs are recovery leftovers, not required outputs of a successful mux.
            return;
        }
        for (const track of this.tracks.values()) {
            for (let index = 0; index < track.outputPaths.length; index++) {
                track.outputPaths[index] = await publish(track.outputPaths[index]);
            }
        }
    }

    private resolveSignal(): AbortSignal {
        const ambient = getOptionalAbortSignal();
        return ambient ? AbortSignal.any([ambient, this.abortController.signal]) : this.abortController.signal;
    }

    private getTrack(trackId: DownloadTrackId): OutputTrack {
        return this.tracks.get(trackId)!;
    }

    private validateTemporaryBasePath(): void {
        if (!fs.existsSync(this.tempPath)) {
            throw new Error("Temporary path directory not exists.");
        }
    }
}
