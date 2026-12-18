import { ChildProcess, spawn } from "child_process";
import { getOptionalAbortSignal } from "./abort";

export const DEFAULT_MAX_DIAGNOSTIC_BYTES = 1024 * 1024;
export const DEFAULT_KILL_GRACE_MS = 3000;

export interface ProcessRunOptions {
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
    readonly captureStdout?: boolean;
    readonly captureStderr?: boolean;
    readonly maxDiagnosticBytes?: number;
    readonly killGraceMs?: number;
    readonly onStdoutChunk?: (chunk: Buffer) => void;
    readonly onStderrChunk?: (chunk: Buffer) => void;
}

export interface ProcessRunResult {
    readonly exitCode: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly stdout: string;
    readonly stderr: string;
    readonly stdoutTruncated: boolean;
    readonly stderrTruncated: boolean;
}

export class ProcessAbortError extends Error {
    constructor(
        readonly command: string,
        options?: ErrorOptions,
    ) {
        super(`${command} was aborted.`, options);
        this.name = "ProcessAbortError";
    }
}

export class ProcessTimeoutError extends Error {
    constructor(
        readonly command: string,
        readonly timeoutMs: number,
        readonly diagnostic: string,
    ) {
        super(`${command} timed out after ${timeoutMs} ms${diagnostic ? `: ${diagnostic}` : "."}`);
        this.name = "ProcessTimeoutError";
    }
}

interface CapturedDiagnostic {
    readonly text: string;
    readonly truncated: boolean;
}

const EMPTY_DIAGNOSTIC: CapturedDiagnostic = { text: "", truncated: false };

function captureDiagnosticStream(
    stream: NodeJS.ReadableStream,
    maxBytes: number,
    capture: boolean,
    onChunk?: (chunk: Buffer) => void,
): () => CapturedDiagnostic {
    const chunks: Buffer[] = [];
    let retainedBytes = 0;
    let truncated = false;
    stream.on("data", (chunk: Buffer | string) => {
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        onChunk?.(data);
        if (!capture) {
            return;
        }
        const remaining = maxBytes - retainedBytes;
        if (data.length > remaining) {
            truncated = true;
        }
        if (remaining > 0) {
            // Copy a capped prefix so one oversized chunk cannot retain its entire backing allocation.
            const retained = data.length <= remaining ? data : Buffer.from(data.subarray(0, remaining));
            chunks.push(retained);
            retainedBytes += retained.length;
        }
    });
    return () => {
        if (!capture) {
            return EMPTY_DIAGNOSTIC;
        }
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        const text = truncated
            ? raw
                ? `${raw}\n[diagnostic output truncated]`
                : "[diagnostic output truncated]"
            : raw;
        return { text, truncated };
    };
}

function safeKill(child: ChildProcess, signal: NodeJS.Signals): void {
    try {
        child.kill(signal);
    } catch {
        // The child may have already exited between checking its status and signalling it.
    }
}

function validateNonNegativeFinite(name: string, value: number): void {
    if (!Number.isFinite(value) || value < 0) {
        throw new RangeError(`${name} must be a non-negative finite number.`);
    }
}

function validatePositiveFinite(name: string, value: number): void {
    if (!Number.isFinite(value) || value <= 0) {
        throw new RangeError(`${name} must be a positive finite number.`);
    }
}

/**
 * Executes an external binary directly (never via a shell) with hidden console windows,
 * bounded diagnostic capture, cancellation/timeout enforcement, and graceful-to-forced termination.
 */
export function runProcess(
    command: string,
    arguments_: readonly string[],
    options: ProcessRunOptions = {},
): Promise<ProcessRunResult> {
    const {
        timeoutMs,
        captureStdout = false,
        captureStderr = false,
        maxDiagnosticBytes = DEFAULT_MAX_DIAGNOSTIC_BYTES,
        killGraceMs = DEFAULT_KILL_GRACE_MS,
        onStdoutChunk,
        onStderrChunk,
    } = options;
    const signal = options.signal ?? getOptionalAbortSignal();

    if (timeoutMs !== undefined) {
        validatePositiveFinite("timeoutMs", timeoutMs);
    }
    validateNonNegativeFinite("maxDiagnosticBytes", maxDiagnosticBytes);
    validateNonNegativeFinite("killGraceMs", killGraceMs);

    if (signal?.aborted) {
        return Promise.reject(new ProcessAbortError(command, { cause: signal.reason }));
    }

    const pipeStdout = captureStdout || onStdoutChunk !== undefined;
    const pipeStderr = captureStderr || onStderrChunk !== undefined;

    return new Promise<ProcessRunResult>((resolve, reject) => {
        const child = spawn(command, [...arguments_], {
            stdio: ["ignore", pipeStdout ? "pipe" : "ignore", pipeStderr ? "pipe" : "ignore"],
            windowsHide: true,
        });

        const readStdout =
            pipeStdout && child.stdout
                ? captureDiagnosticStream(child.stdout, maxDiagnosticBytes, captureStdout, onStdoutChunk)
                : () => EMPTY_DIAGNOSTIC;
        const readStderr =
            pipeStderr && child.stderr
                ? captureDiagnosticStream(child.stderr, maxDiagnosticBytes, captureStderr, onStderrChunk)
                : () => EMPTY_DIAGNOSTIC;

        let settled = false;
        let termination: "abort" | "timeout" | undefined;
        let timeoutTimer: NodeJS.Timeout | undefined;
        let killGraceTimer: NodeJS.Timeout | undefined;

        const cleanup = () => {
            if (timeoutTimer) {
                clearTimeout(timeoutTimer);
                timeoutTimer = undefined;
            }
            if (killGraceTimer) {
                clearTimeout(killGraceTimer);
                killGraceTimer = undefined;
            }
            signal?.removeEventListener("abort", onAbort);
        };

        const settle = (action: () => void) => {
            if (!settled) {
                settled = true;
                cleanup();
                action();
            }
        };

        const terminate = (reason: "abort" | "timeout") => {
            if (settled || termination) {
                return;
            }
            termination = reason;
            if (timeoutTimer) {
                clearTimeout(timeoutTimer);
                timeoutTimer = undefined;
            }
            if (child.exitCode === null && child.signalCode === null) {
                safeKill(child, "SIGTERM");
                killGraceTimer = setTimeout(() => {
                    safeKill(child, "SIGKILL");
                }, killGraceMs);
                killGraceTimer.unref?.();
            }
        };

        const onAbort = () => terminate("abort");

        if (signal) {
            signal.addEventListener("abort", onAbort, { once: true });
            if (signal.aborted) {
                onAbort();
            }
        }

        if (timeoutMs !== undefined && !termination) {
            timeoutTimer = setTimeout(() => terminate("timeout"), timeoutMs);
            timeoutTimer.unref?.();
        }

        child.once("exit", () => {
            if (killGraceTimer) {
                clearTimeout(killGraceTimer);
                killGraceTimer = undefined;
            }
            if (termination) {
                // Prevent a leaked grandchild holding inherited stdio descriptors from blocking settlement.
                child.stdout?.destroy();
                child.stderr?.destroy();
            }
        });

        child.once("error", (error) => {
            settle(() => {
                if (termination === "abort") {
                    reject(new ProcessAbortError(command, { cause: signal?.reason }));
                    return;
                }
                if (termination === "timeout") {
                    const stdout = readStdout();
                    const stderr = readStderr();
                    const detail = [stderr.text, stdout.text].filter(Boolean).join("\n");
                    reject(new ProcessTimeoutError(command, timeoutMs!, detail));
                    return;
                }
                reject(error);
            });
        });

        child.once("close", (exitCode, exitSignal) => {
            // Wait for close before settling so terminated children release file handles before caller cleanup.
            settle(() => {
                const stdout = readStdout();
                const stderr = readStderr();
                if (termination === "abort") {
                    reject(new ProcessAbortError(command, { cause: signal?.reason }));
                    return;
                }
                if (termination === "timeout") {
                    const detail = [stderr.text, stdout.text].filter(Boolean).join("\n");
                    reject(new ProcessTimeoutError(command, timeoutMs!, detail));
                    return;
                }
                resolve({
                    exitCode,
                    signal: exitSignal,
                    stdout: stdout.text,
                    stderr: stderr.text,
                    stdoutTruncated: stdout.truncated,
                    stderrTruncated: stderr.truncated,
                });
            });
        });
    });
}
