# Changelog

## 6.0.0-beta.14

### Added

-   Support per-session `logger` (`Logger | false`) in `DownloaderConfig` backed by a unified `AsyncLocalStorage`
    execution context (shared with abort signals), and export the `Logger` type.
-   Include `currentBytesPerSecond` on `chunk-downloaded` event payloads.

### Changed

-   Unify external subprocess execution (`ffmpeg`, `mkvmerge`, `mp4decrypt`, and Windows registry proxy discovery) behind
    a shared runner with `windowsHide: true`, `AbortSignal` cancellation, timeout enforcement with graceful-to-forced
    termination, and a consistent bounded diagnostic capture strategy.
-   Extend `Muxer.isAvailable` and `MuxRequest` with `AbortSignal` cancellation, remove internal `ExecutableRunner`
    from public exports and built-in muxer constructors (`new FFmpegMuxer(format?)`, `new MkvmergeMuxer()`), and allow
    `controller.abort()` to cancel muxer availability probes and active muxing during finalization while preserving
    recoverable track files.
-   Remove process-wide logger and proxy singletons from the reusable core: CLI proxy discovery now resolves default
    proxies explicitly before creating the downloader, and non-TTY chunk progress lines are formatted in the CLI layer.
-   Write console error logs to `stderr` instead of `stdout`, and replace CLI flag names in core warning and error
    messages with library-neutral descriptions.

### Fixed

-   Stop warning about `keepEncryptedChunks` when `keepTemporaryFiles` (`--keep`) is enabled.

## 6.0.0-beta.13

### Added

-   Download and mux selected HLS WebVTT subtitle renditions into one MKV using FFmpeg. Interactive variant selection
    checks all compatible subtitle tracks by default (and skips subtitle prompts with a warning when `--slice` or
    `--no-merge` is set). Library selectors can choose subtitle tracks from the same option, while omitting
    `streamSelector` continues to select only non-subtitle tracks.

### Changed

-   Use Node.js terminal color detection for logs. Warning colors now follow stderr.
-   Validate FFmpeg MKV subtitle muxer availability and HLS WebVTT subtitle format before downloading media chunks, and
    report the temporary workspace path when an archive download fails after creating recoverable outputs.

## 6.0.0-beta.12

### Fixed

-   Clear the download progress panel before merging or muxing starts, instead of leaving it visible until finalization ends.

## 6.0.0-beta.11

### Fixed

-   Prevent `--help` descriptions from being truncated by upgrading erii to 3.0.0-beta.4. Help now wraps to the terminal
    width and uses a stacked layout in narrow terminals. ([#155](https://github.com/Last-Order/Minyami/issues/155))

## 6.0.0-beta.10

### Changed

-   Download progress now updates in place, showing overall progress, speed in Mbps, elapsed time, and estimated time
    remaining for non-live downloads.
-   The progress display adapts to terminal width and clears automatically when the download ends. Warnings, errors,
    and output file locations remain visible.
-   Download speed now reflects recent transfer activity.
-   Redirected command output continues to use plain-text logs.

## 6.0.0-beta.9

### Added

-   Support HLS `EXT-X-DEFINE` variables with `NAME`/`VALUE`, master-to-media `IMPORT`, and percent-decoded
    `QUERYPARAM` values from the final playlist URL. Resolve references before URLs, preserve explicit imports across
    live refreshes, and reject undefined references and duplicate variable declarations.

## 6.0.0-beta.8 - 2026-10-16

### Changed

-   Reduce download and merge I/O overhead with asynchronous chunk writes and renames, reuse of buffered HTTP
    responses, and larger merge read buffers.

### Fixed

-   Merge CLI/config-file options before applying proxy discovery and debug settings, using erii's CLI validation.
    Continue ignoring unreadable or malformed configuration files.
-   Treat mkvmerge exit code 1 as a warning and display its diagnostics without discarding a completed output.
    Fatal process errors and missing, empty, or non-file mux outputs still fail while preserving merged input tracks.
-   Capture bounded stdout and stderr diagnostics from muxing tools so warnings printed to stdout remain visible.

## 6.0.0-beta.7 - 2026-09-18

### Changed

-   Stage merged tracks and muxed outputs inside the task's `minyami_...` workspace, then move completed outputs to
    the destination with exclusive conflict handling and numeric suffixes. Failed or aborted sessions retain staged files.
    Output staging and `task.json` live at the workspace root; chunks stay in per-track subdirectories.
-   Upgraded erii to 3.0.0-beta.2 and switched CLI loading to its ESM entry point, preserving existing argument parsing.
-   Replaced the local erii wrapper with its native schema and types for commands, aliases, and scoped options.

### Fixed

-   Keep undeletable intermediate tracks in the temporary workspace after successful muxing, without letting
    attempts to move those leftovers fail an otherwise completed download.
-   Retain only initialization segments needed by selected HLS media when slicing, avoiding initialization-only output files.
-   Accept compressed chunk responses without comparing decoded data against the encoded `Content-Length`, while
    continuing to reject truncated HTTP responses before publishing files.
-   Treat empty chunk responses (including `Content-Length: 0`) as download failures and apply the existing retry policy.
-   Reported missing download inputs with help, and rejected non-string output/slice values without interrupting command dispatch.

## 6.0.0-beta.6 - 2026-09-15

### Fixed

-   Limited live playlist refresh recovery to playlist HTTP request failures. Parsing, adaptation, and key preparation
    errors now fail the download; key HTTP errors no longer masquerade as normal stream completion.
-   Removed the implicit five-second HLS segment-duration fallback. Zero durations are preserved, and malformed
    or non-finite `EXTINF` durations now fail parsing instead of producing incorrect timing.

### Added

-   Added `minyami <input> [options]` as shorthand for `minyami -d <input> [options]`, with the URL or local path
    immediately after `minyami`. Existing explicit download commands remain supported.
-   Added a versioned `task.json` to retained temporary workspaces with non-sensitive source, output, execution, and
    selected-track metadata for future recovery tooling.

## 6.0.0-beta.5 - 2026-09-01

### Changed

-   Interactive HLS master-playlist selection now accepts multiple compatible audio renditions after choosing a
    video track. The declared default rendition, or the first rendition when no default exists, is preselected;
    selected audio tracks are downloaded independently and muxed with the video into one output when possible.

## 6.0.0-beta.4 - 2026-08-25

### Changed

-   Accepted opaque and parallel DRM `KEYFORMAT` metadata for `SAMPLE-AES` HLS while continuing to use only explicit
    raw decryption keys. Missing keys now report that the content is protected before media downloads begin.

## 6.0.0-beta.3 - 2026-08-23

### Breaking changes

-   Changed `HLSSourceOptions.explicitKeys`, `ArchiveDownloaderConfig.explicitKeys`, and `LiveDownloaderConfig.explicitKeys` from strings to structured `HLSExplicitKey` values. The CLI continues to accept `key` and now also parses `kid:key`, retaining the optional KID for future per-key selection without changing current adapter resolution. Multiple CLI keys now require repeated `--key` options; comma-separated values are no longer expanded.

### Changed

-   Removed legacy Hibiki and YouTube site-specific behavior. Abema segment filtering now also applies to refreshed live playlists.
-   Added an optional per-track source container override so mixed-container HLS renditions retain accurate file extensions without breaking existing custom sources.
-   Centralized HLS profile selection and distinguish MPEG-TS `EXT-X-MAP` PAT/PMT initialization sections from fMP4 `ftyp`/`moov` initialization sections instead of treating every map as fMP4.
-   Replaced the legacy Windows registry wrapper so automatic system-proxy discovery no longer triggers Node.js `DEP0190` warnings.

### Added

-   Added fMP4/CMAF `SAMPLE-AES` support with progressive output. Bento4 `mp4decrypt` is required.
-   Added HLS Packed AAC `SAMPLE-AES` decryption, preserving timed ID3 metadata while decrypting ADTS frames and supporting mixed MPEG-TS video plus AAC audio renditions.

## 6.0.0-beta.2 - 2026-08-14

### Added

-   Added MPEG-TS SAMPLE-AES decryption for H.264, AAC, AC-3, and E-AC-3.

## 6.0.0-beta.1 - 2026-08-04

### Breaking changes

-   Replaced the exported `ArchiveDownloader` and `LiveDownloader` classes with the `createArchiveDownloader()` and `createLiveDownloader()` controller factories. Downloads now expose state through `getSnapshot()`, `download()` promises resolve after the full lifecycle completes, and live downloads use `stop()` instead of `stopDownload()`.
-   Removed archive download resumption, including the `resume` CLI command and `ArchiveDownloader.resume()`.
-   Removed built-in NicoVideo and NicoLive download support.
-   Archive and live downloads now both drop a chunk after reaching the user-configured retry limit; archive downloads no longer retry ordinary failed chunks indefinitely.
-   Changed the `chunk-downloaded` event payload. The 5.x `taskname`, `finishedChunksCount`, `totalChunksCount`, `chunkSpeed`, `ratioSpeed`, and `eta` fields were replaced by `taskName`, `trackId`, `completedChunkCount`, `successfulChunkCount`, `droppedChunkCount`, `totalChunkCount`, `successfulChunksPerSecond`, `successfulDurationRatio`, and `completionEta`.
-   Changed `--slice` selection from the 5.x segment-start rule to segment overlap with a half-open `[start, end)` range. Segments spanning `start` are now included, while segments starting exactly at `end` are excluded, so boundary segments and output duration may differ.
-   Removed the `--chunk-naming-strategy` CLI option and the corresponding `chunkNamingStrategy` library configuration. Temporary HLS chunks now use the mixed `sequence_upstream-name` format.
-   Published the package as ESM-only bundles. CommonJS `require()` and internal `dist/` module paths are no longer supported.
-   Raised the minimum supported Node.js version to 24.
-   Changed the default parent directory for temporary workspaces from the system temporary directory to the current working directory.
-   Removed the `--clean` CLI command. Temporary workspaces that cannot be deleted automatically must now be removed manually.
-   Removed the `--format` CLI option and `DownloaderConfig.format`. `--output` / `DownloaderConfig.output` is now an output basename: a recognized video extension is discarded, and the actual output extension is selected from the source or muxer container.
-   Changed explicit-key handling in the common HLS adapter. `--key` and `HLSSourceOptions.explicitKeys` now accept at most one key for this adapter; when supplied, that key is used for every key URI and remote key downloads are skipped. Site-specific HLS adapters retain their own key handling.

### Added

-   Added interactive video and audio selection for HLS master playlists. Choices show available resolution, frame rate, codec, bandwidth, language, and channel information, and the playlist's default audio rendition is preselected. Downloads start immediately when there is no choice to make; non-interactive terminals automatically use all tracks from the highest-bandwidth option.
-   Added downloading of external HLS audio renditions and audio-only variants. Selected tracks are downloaded independently with separate progress, and remain as separate output files when they cannot be muxed.
-   Added automatic muxing of separate video and audio tracks. Minyami uses `mkvmerge` when available and falls back to FFmpeg.
-   Added end-to-end HLS byte-range downloads for `EXT-X-BYTERANGE` media segments and `EXT-X-MAP:BYTERANGE` initialization sections. Custom download sources can also publish an optional byte range on each item.

### Changed

-   CLI completion and ETA now count both successful and dropped chunks, while speed and downloaded-duration figures count only successful chunks. Progress output reports successful and dropped counts separately.
-   Improved compatibility with HLS playlists containing blank or comment lines and AES-128 encryption metadata.
-   Non-debug error logs now include the underlying error message when available.
-   HLS tracks kept without audio/video muxing use `.ts`. If neither muxer is available, separate track files are retained; `mkvmerge` produces `.mkv`, while FFmpeg produces `.mp4` with `faststart`. Successful muxing removes the intermediate track files.
