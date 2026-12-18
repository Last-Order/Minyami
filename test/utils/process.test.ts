import { randomUUID } from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { describe, expect, test } from "vitest";
import { runWithAbortSignal } from "@/utils/abort";
import { ProcessAbortError, ProcessTimeoutError, runProcess } from "@/utils/process";
import { withTempDirectory } from "../helpers/filesystem";

describe("runProcess", () => {
    test("captures requested channels and reports exit status", async () => {
        const result = await runProcess(
            process.execPath,
            ["-e", "process.stdout.write('hello out'); process.stderr.write('hello err'); process.exitCode = 3;"],
            { captureStdout: true, captureStderr: true },
        );

        expect(result).toEqual({
            exitCode: 3,
            signal: null,
            stdout: "hello out",
            stderr: "hello err",
            stdoutTruncated: false,
            stderrTruncated: false,
        });
    });

    test("drains oversized output while retaining a bounded diagnostic prefix", async () => {
        const result = await runProcess(
            process.execPath,
            ["-e", "process.stderr.write('a'.repeat(4096)); process.exitCode = 1;"],
            { captureStderr: true, maxDiagnosticBytes: 128 },
        );

        expect(result.exitCode).toBe(1);
        expect(result.stderrTruncated).toBe(true);
        expect(result.stderr).toContain("[diagnostic output truncated]");
        expect(result.stderr.length).toBeLessThan(200);
    });

    test("rejects immediately without spawning when signal is already aborted", async () => {
        await withTempDirectory("minyami-process-preabort-", async (directory) => {
            const marker = path.join(directory, "spawned.txt");
            const controller = new AbortController();
            controller.abort(new Error("already cancelled"));

            await expect(
                runProcess(process.execPath, ["-e", `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`], {
                    signal: controller.signal,
                }),
            ).rejects.toBeInstanceOf(ProcessAbortError);
            expect(fs.existsSync(marker)).toBe(false);
        });
    });

    test("aborts a running process and waits for it to release resources before rejecting", async () => {
        await withTempDirectory("minyami-process-abort-", async (directory) => {
            const lockFile = path.join(directory, "held.tmp");
            const controller = new AbortController();
            let aborted = false;

            const execution = runProcess(
                process.execPath,
                [
                    "-e",
                    `const fs = require('fs'); const fd = fs.openSync(${JSON.stringify(lockFile)}, 'w'); fs.writeSync(fd, 'busy'); console.log('READY'); setInterval(() => {}, 1000);`,
                ],
                {
                    captureStdout: true,
                    signal: controller.signal,
                    onStdoutChunk: (chunk) => {
                        if (!aborted && chunk.toString("utf8").includes("READY")) {
                            aborted = true;
                            controller.abort();
                        }
                    },
                },
            );

            await expect(execution).rejects.toBeInstanceOf(ProcessAbortError);
            // Deleting the file opened by the child succeeds immediately once close has settled.
            await expect(fs.promises.rm(lockFile)).resolves.toBeUndefined();
        });
    });

    test("inherits the ambient ALS abort signal when options.signal is omitted", async () => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 80);

        await expect(
            runWithAbortSignal(controller.signal, () =>
                runProcess(process.execPath, ["-e", "setInterval(() => {}, 1000);"]),
            ),
        ).rejects.toBeInstanceOf(ProcessAbortError);
    });

    test("terminates a hanging process after timeoutMs with captured diagnostics", async () => {
        const execution = runProcess(
            process.execPath,
            ["-e", "process.stderr.write('still working'); setInterval(() => {}, 1000);"],
            { captureStderr: true, timeoutMs: 150, killGraceMs: 100 },
        );

        await expect(execution).rejects.toBeInstanceOf(ProcessTimeoutError);
        await execution.catch((error: unknown) => {
            if (!(error instanceof ProcessTimeoutError)) {
                throw error;
            }
            expect(error.timeoutMs).toBe(150);
            expect(error.diagnostic).toContain("still working");
        });
    });

    test("rejects with spawn error for a missing executable", async () => {
        const missing = path.join(os.tmpdir(), `minyami-missing-${randomUUID()}`, "binary");

        await expect(runProcess(missing, [])).rejects.toThrow();
    });

    test("validates numeric option bounds", () => {
        expect(() => runProcess(process.execPath, [], { timeoutMs: 0 })).toThrow(RangeError);
        expect(() => runProcess(process.execPath, [], { timeoutMs: Number.NaN })).toThrow(RangeError);
        expect(() => runProcess(process.execPath, [], { maxDiagnosticBytes: -1 })).toThrow(RangeError);
        expect(() => runProcess(process.execPath, [], { killGraceMs: -1 })).toThrow(RangeError);
    });
});
