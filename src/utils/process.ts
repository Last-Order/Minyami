import { ChildProcess, spawn } from "child_process";
import { getOptionalAbortSignal } from "./abort";

const MAX_DIAGNOSTIC_BYTES = 1024 * 1024;
const KILL_GRACE_MS = 3000;

export interface ProcessRunOptions {
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
    readonly captureStdout?: boolean;
    readonly captureStderr?: boolean;
    readonly onStderrChunk?: (chunk: Buffer) => void;
}

export interface ProcessRunResult {
    readonly exitCode: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly stdout: string;
    readonly stderr: string;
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

function captureDiagnosticStream(
    stream: NodeJS.ReadableStream,
    capture: boolean,
    onChunk?: (chunk: Buffer) => void,
): () => string {
    const chunks: Buffer[] = [];
    let retainedBytes = 0;
    let truncated = false;
    stream.on("data", (chunk: Buffer | string) => {
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        onChunk?.(data);
        if (!capture) {
            return;
        }
        const remaining = MAX_DIAGNOSTIC_BYTES - retainedBytes;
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
            return "";
        }
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        if (!truncated) {
            return raw;
        }
        return raw ? `${raw}\n[diagnostic output truncated]` : "[diagnostic output truncated]";
    };
}

function safeKill(child: ChildProcess, signal: NodeJS.Signals): void {
    try {
        child.kill(signal);
    } catch {
        // The child may have already exited between checking its status and signalling it.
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
    const { timeoutMs, captureStdout = false, captureStderr = false, onStderrChunk } = options;
    const signal = options.signal ?? getOptionalAbortSignal();

    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
        throw new RangeError("timeoutMs must be a positive finite number.");
    }

    if (signal?.aborted) {
        return Promise.reject(new ProcessAbortError(command, { cause: signal.reason }));
    }

    const pipeStderr = captureStderr || onStderrChunk !== undefined;

    return new Promise<ProcessRunResult>((resolve, reject) => {
        const child = spawn(command, [...arguments_], {
            stdio: ["ignore", captureStdout ? "pipe" : "ignore", pipeStderr ? "pipe" : "ignore"],
            windowsHide: true,
        });

        const readStdout = captureStdout && child.stdout ? captureDiagnosticStream(child.stdout, true) : () => "";
        const readStderr =
            pipeStderr && child.stderr ? captureDiagnosticStream(child.stderr, captureStderr, onStderrChunk) : () => "";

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
                }, KILL_GRACE_MS);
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
                    const detail = [readStderr(), readStdout()].filter(Boolean).join("\n");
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
                    const detail = [stderr, stdout].filter(Boolean).join("\n");
                    reject(new ProcessTimeoutError(command, timeoutMs!, detail));
                    return;
                }
                resolve({
                    exitCode,
                    signal: exitSignal,
                    stdout,
                    stderr,
                });
            });
        });
    });
}
