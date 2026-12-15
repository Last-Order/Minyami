import { describe, expect, jest, test } from "@jest/globals";
import { createCliDownloadConfiguration, mergeCliOptions } from "@/cli/download_options";
import { StreamCatalog, SubtitleTrack, VideoTrack } from "@/core/source/stream_selection";
import logger from "@/utils/log";

describe("CLI download options", () => {
    test("applies config-file defaults without mutating parser options", () => {
        const options = Object.freeze({ threads: undefined, output: "command-output", live: true });
        const fileOptions = Object.freeze({ threads: 8, output: "config-output", unknown: "ignored later" });

        expect(mergeCliOptions(options, fileOptions)).toEqual({
            threads: 8,
            output: "command-output",
            live: true,
            unknown: "ignored later",
        });
        expect(options).toEqual({ threads: undefined, output: "command-output", live: true });
    });

    test("maps CLI names and the shared retry setting to core options", () => {
        const config = createCliDownloadConfiguration({
            live: true,
            slice: "01:00-02:00",
            retries: 3,
            keep: true,
            key: ["first:key-a", "key-b"],
            unknown: "do not forward",
        });

        expect(config.live).toBe(true);
        expect(config.slice).toBe("01:00-02:00");
        expect(config.downloader).toMatchObject({
            sourceRequestAttempts: 3,
            taskAttempts: 3,
            keepTemporaryFiles: true,
            explicitKeys: [{ kid: "first", key: "key-a" }, { key: "key-b" }],
        });
        expect(config.downloader).not.toHaveProperty("unknown");
        expect(config.downloader.streamSelector).toBeInstanceOf(Function);
    });

    test("preserves explicit false flags while replacing file defaults", () => {
        expect(
            mergeCliOptions(
                { verbose: false, noProxy: false, threads: 4 },
                { verbose: true, noProxy: true, threads: 8 },
            ),
        ).toEqual({ verbose: false, noProxy: false, threads: 4 });
    });

    test("adapts streamSelector to skip subtitles with a warning when slice or noMerge is set", async () => {
        const warning = jest.spyOn(logger, "warning").mockImplementation(() => undefined);
        try {
            const video: VideoTrack = { id: "video-1", type: "video" };
            const subtitle: SubtitleTrack = { id: "subtitle-1", type: "subtitle", name: "English", language: "en" };
            const catalog: StreamCatalog = {
                tracks: [video, subtitle],
                options: [{ id: "option-1", tracks: [video, subtitle] }],
            };

            const config = createCliDownloadConfiguration({ slice: "00:00-01:00", noMerge: true });
            await expect(config.downloader.streamSelector!(catalog)).resolves.toEqual([video]);
            expect(warning).toHaveBeenCalledWith(
                "Skipping subtitle selection because --slice is enabled and --no-merge is enabled.",
            );
        } finally {
            warning.mockRestore();
        }
    });
});
