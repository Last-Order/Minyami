import { getOptionalAbortSignal } from "@/utils/abort";
import { ProcessAbortError, runProcess } from "@/utils/process";

const AVAILABILITY_TIMEOUT_MS = 10_000;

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

/** Probes an external binary directly so paths are never interpreted by a shell. */
export async function isExecutableAvailable(
    command: string,
    versionArguments: readonly string[],
    signal?: AbortSignal,
): Promise<boolean> {
    const effectiveSignal = signal ?? getOptionalAbortSignal();
    try {
        const result = await runProcess(command, versionArguments, {
            signal: effectiveSignal,
            timeoutMs: AVAILABILITY_TIMEOUT_MS,
        });
        return result.exitCode === 0;
    } catch (error) {
        if (effectiveSignal?.aborted || error instanceof ProcessAbortError) {
            throw error;
        }
        return false;
    }
}

/** Executes an external binary directly so media paths are never interpreted by a shell. */
export async function runExecutable(
    command: string,
    arguments_: readonly string[],
    signal?: AbortSignal,
): Promise<void> {
    const result = await runProcess(command, arguments_, {
        // mkvmerge writes warnings to stdout; retain both channels with a bounded diagnostic cap.
        captureStdout: true,
        captureStderr: true,
        signal,
    });
    if (result.exitCode === 0) {
        return;
    }
    const detail = [result.stderr, result.stdout].filter(Boolean).join("\n");
    throw new ExecutableExitError(command, result.exitCode, detail);
}
