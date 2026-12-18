import logger from "@/utils/log";
import { MATROSKA_CONTAINER } from "../media_container";
import { ExecutableExitError, ExecutableRunner, SystemExecutableRunner } from "./executable_runner";
import { Muxer, MuxRequest } from "./types";

class ConfigurableMkvmergeMuxer implements Muxer {
    readonly name = "mkvmerge";
    readonly outputContainer = MATROSKA_CONTAINER;

    constructor(private readonly runner: ExecutableRunner) {}

    isAvailable(signal?: AbortSignal): Promise<boolean> {
        return this.runner.isAvailable("mkvmerge", ["--version"], signal ? { signal } : undefined);
    }

    async mux(request: MuxRequest): Promise<void> {
        const runOptions =
            request.signal !== undefined || request.timeoutMs !== undefined
                ? {
                      ...(request.signal ? { signal: request.signal } : {}),
                      ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}),
                  }
                : undefined;
        try {
            await this.runner.run(
                "mkvmerge",
                ["--quiet", "--output", request.outputPath, ...request.inputs.map((input) => input.inputPath)],
                runOptions,
            );
        } catch (error) {
            // mkvmerge exit code 1 means muxing continued with warnings; code 2 and process failures remain fatal.
            if (!(error instanceof ExecutableExitError) || error.exitCode !== 1) {
                throw error;
            }
            logger.warning(`mkvmerge completed with warnings.${error.diagnostic ? `\n${error.diagnostic}` : ""}`);
        }
    }
}

/** Internal factory allowing tests to inject a custom ExecutableRunner without exposing it in public constructors. */
export function createMkvmergeMuxer(runner: ExecutableRunner): Muxer {
    return new ConfigurableMkvmergeMuxer(runner);
}

export class MkvmergeMuxer implements Muxer {
    private readonly delegate: Muxer = new ConfigurableMkvmergeMuxer(new SystemExecutableRunner());
    readonly name = "mkvmerge";
    readonly outputContainer = MATROSKA_CONTAINER;

    isAvailable(signal?: AbortSignal): Promise<boolean> {
        return this.delegate.isAvailable(signal);
    }

    mux(request: MuxRequest): Promise<void> {
        return this.delegate.mux(request);
    }
}
