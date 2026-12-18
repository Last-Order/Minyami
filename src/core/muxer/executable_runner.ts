import { getOptionalAbortSignal } from "@/utils/abort";
import { ProcessAbortError, runProcess } from "@/utils/process";

const DEFAULT_AVAILABILITY_TIMEOUT_MS = 10_000;

export interface ExecutableRunOptions {
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
}

export interface ExecutableRunner {
    isAvailable(command: string, versionArguments: readonly string[], options?: ExecutableRunOptions): Promise<boolean>;
    run(command: string, arguments_: readonly string[], options?: ExecutableRunOptions): Promise<void>;
}

/** Retains process status so each tool adapter can interpret its own exit-code conventions. */
export class ExecutableExitError extends Error {
    constructor(
        command: string,
        readonly exitCode: number | null,
        readonly diagnostic: string,
    ) {
        super(
            `${command} exited with code ${exitCode === null ? "unknown" : exitCode}${diagnostic ? `: ${diagnostic}` : "."}`,
        );
        this.name = "ExecutableExitError";
    }
}

/** Executes binaries directly so media paths are never interpreted by a shell. */
export class SystemExecutableRunner implements ExecutableRunner {
    async isAvailable(
        command: string,
        versionArguments: readonly string[],
        options?: ExecutableRunOptions,
    ): Promise<boolean> {
        const signal = options?.signal ?? getOptionalAbortSignal();
        try {
            const result = await runProcess(command, versionArguments, {
                signal,
                timeoutMs: options?.timeoutMs ?? DEFAULT_AVAILABILITY_TIMEOUT_MS,
            });
            return result.exitCode === 0;
        } catch (error) {
            if (signal?.aborted || error instanceof ProcessAbortError) {
                throw error;
            }
            return false;
        }
    }

    async run(command: string, arguments_: readonly string[], options?: ExecutableRunOptions): Promise<void> {
        const result = await runProcess(command, arguments_, {
            // mkvmerge writes warnings to stdout; retain both channels with a bounded diagnostic cap.
            captureStdout: true,
            captureStderr: true,
            signal: options?.signal,
            timeoutMs: options?.timeoutMs,
        });
        if (result.exitCode === 0) {
            return;
        }
        const detail = [result.stderr, result.stdout].filter(Boolean).join("\n");
        throw new ExecutableExitError(command, result.exitCode, detail);
    }
}
