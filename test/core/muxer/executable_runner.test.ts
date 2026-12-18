import { randomUUID } from "crypto";
import * as os from "os";
import * as path from "path";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { ExecutableExitError, isExecutableAvailable, runExecutable } from "@/core/muxer/executable_runner";
import { ProcessAbortError, ProcessTimeoutError, runProcess } from "@/utils/process";

vi.mock("@/utils/process", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/utils/process")>();
    return {
        ...actual,
        runProcess: vi.fn(actual.runProcess),
    };
});

beforeEach(async () => {
    const actual = await vi.importActual<typeof import("@/utils/process")>("@/utils/process");
    vi.mocked(runProcess).mockReset().mockImplementation(actual.runProcess);
});

describe("executable availability", () => {
    test.each([0, 1])("reports availability from exit code %i", async (code) => {
        await expect(isExecutableAvailable(process.execPath, ["-e", `process.exit(${code})`])).resolves.toBe(
            code === 0,
        );
    });

    test("reports a missing executable as unavailable", async () => {
        const missingCommand = path.join(os.tmpdir(), `minyami-missing-${randomUUID()}`, "executable");

        await expect(isExecutableAvailable(missingCommand, [])).resolves.toBe(false);
    });

    test("treats a timed-out availability probe as unavailable", async () => {
        vi.mocked(runProcess).mockRejectedValueOnce(new ProcessTimeoutError("ffmpeg", 10_000, ""));

        await expect(isExecutableAvailable("ffmpeg", ["-version"])).resolves.toBe(false);
        expect(runProcess).toHaveBeenCalledWith("ffmpeg", ["-version"], expect.objectContaining({ timeoutMs: 10_000 }));
    });

    test("propagates cancellation from an aborted availability probe", async () => {
        const controller = new AbortController();
        controller.abort();

        await expect(
            isExecutableAvailable(process.execPath, ["-e", "process.exit(0)"], controller.signal),
        ).rejects.toBeInstanceOf(ProcessAbortError);
    });
});

describe("executable results", () => {
    test("retains exit status and diagnostics from both output channels", async () => {
        const result = runExecutable(process.execPath, [
            "-e",
            "process.stdout.write('Warning: stdout detail'); process.stderr.write('stderr detail'); process.exitCode = 1;",
        ]);

        await expect(result).rejects.toBeInstanceOf(ExecutableExitError);
        await expect(result).rejects.toMatchObject({
            exitCode: 1,
            diagnostic: "stderr detail\nWarning: stdout detail",
        });
    });

    test("bounds retained diagnostics while continuing to drain the process", async () => {
        const result = runExecutable(process.execPath, [
            "-e",
            "process.stdout.write('x'.repeat(2 * 1024 * 1024)); process.exitCode = 2;",
        ]);

        await expect(result).rejects.toMatchObject({ exitCode: 2 });
        await result.catch((error: unknown) => {
            if (!(error instanceof ExecutableExitError)) {
                throw error;
            }
            expect(error.diagnostic).toContain("[diagnostic output truncated]");
            expect(error.diagnostic.length).toBeLessThan(1024 * 1024 + 100);
        });
    });

    test("cancels running executables via AbortSignal", async () => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 80);

        await expect(
            runExecutable(process.execPath, ["-e", "setInterval(() => {}, 1000);"], controller.signal),
        ).rejects.toBeInstanceOf(ProcessAbortError);
    });
});
