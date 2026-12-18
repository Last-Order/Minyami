import * as fs from "fs";
import * as path from "path";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { IsoBmffSampleAesHandler } from "@/core/download/encryption/sample_aes/iso_bmff/handler";
import { runMp4Decrypt } from "@/core/download/encryption/sample_aes/iso_bmff/runner";
import { FatalDecryptionError } from "@/core/download/encryption/types";
import { runWithAbortSignal } from "@/utils/abort";
import { ProcessAbortError, runProcess } from "@/utils/process";
import { withTempDirectory } from "../../../helpers/filesystem";
import {
    createClearInitialization,
    createMediaFragment,
    createProtectedInitialization,
} from "../../../helpers/isobmff";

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

const key = "11".repeat(16);
const initializationEncryption = {
    scheme: "iso-bmff-sample-aes" as const,
    operation: "initialization" as const,
    keys: [{ selector: "1", keyId: "fixture:key" }],
};

describe("IsoBmffSampleAesHandler", () => {
    test("decrypts init and media separately with fragments-info", async () => {
        await withTempDirectory("minyami-fmp4-handler-", async (directory) => {
            const encryptedInitialization = path.join(directory, "encrypted-init.mp4");
            const clearInitialization = path.join(directory, "clear-init.mp4");
            const encryptedFragment = path.join(directory, "encrypted.m4s");
            const clearFragment = path.join(directory, "clear.m4s");
            const clearInitBytes = createClearInitialization();
            fs.writeFileSync(encryptedInitialization, createProtectedInitialization());
            fs.writeFileSync(encryptedFragment, createMediaFragment("fragment"));
            const calls: string[][] = [];
            let fragmentsInfo: Buffer | undefined;
            vi.mocked(runProcess).mockImplementation(async (command, arguments_) => {
                expect(command).toBe("mp4decrypt");
                calls.push([...arguments_]);
                const inputPath = arguments_[arguments_.length - 2];
                const outputPath = arguments_[arguments_.length - 1];
                const fragmentsInfoIndex = arguments_.indexOf("--fragments-info");
                if (fragmentsInfoIndex >= 0) {
                    fragmentsInfo = fs.readFileSync(arguments_[fragmentsInfoIndex + 1]);
                }
                fs.writeFileSync(outputPath, fragmentsInfoIndex >= 0 ? fs.readFileSync(inputPath) : clearInitBytes);
                return { exitCode: 0, signal: null, stdout: "", stderr: "" };
            });

            const handler = new IsoBmffSampleAesHandler();
            const signal = new AbortController().signal;
            const keys = new Map([["fixture:key", key]]);
            const protectedInitialization = createProtectedInitialization();
            const fragmentEncryption = {
                scheme: "iso-bmff-sample-aes" as const,
                operation: "fragment" as const,
                keys: initializationEncryption.keys,
                fragmentsInfoBase64: protectedInitialization.toString("base64"),
            };

            await runWithAbortSignal(signal, () =>
                handler.decrypt({
                    inputPath: encryptedInitialization,
                    outputPath: clearInitialization,
                    encryption: initializationEncryption,
                    keys,
                }),
            );
            await runWithAbortSignal(signal, () =>
                handler.decrypt({
                    inputPath: encryptedFragment,
                    outputPath: clearFragment,
                    encryption: fragmentEncryption,
                    keys,
                }),
            );

            expect(calls[0].slice(0, 2)).toEqual(["--key", `1:${key}`]);
            expect(calls[1]).toContain("--fragments-info");
            expect(fragmentsInfo).toEqual(protectedInitialization);
            expect(fs.readFileSync(clearInitialization)).toEqual(clearInitBytes);
            expect(fs.readFileSync(clearFragment)).toEqual(createMediaFragment("fragment"));
        });
    });

    test("removes partial output and reports tool failures as fatal", async () => {
        await withTempDirectory("minyami-fmp4-handler-error-", async (directory) => {
            const inputPath = path.join(directory, "encrypted-init.mp4");
            const outputPath = path.join(directory, "clear-init.mp4");
            fs.writeFileSync(inputPath, createProtectedInitialization());
            vi.mocked(runProcess).mockRejectedValueOnce(new Error("ERROR: fixture failure"));
            const handler = new IsoBmffSampleAesHandler();

            await expect(
                runWithAbortSignal(new AbortController().signal, () =>
                    handler.decrypt({
                        inputPath,
                        outputPath,
                        encryption: initializationEncryption,
                        keys: new Map([["fixture:key", key]]),
                    }),
                ),
            ).rejects.toBeInstanceOf(FatalDecryptionError);
            expect(fs.existsSync(inputPath)).toBe(true);
            expect(fs.existsSync(outputPath)).toBe(false);
        });
    });
});

describe("runMp4Decrypt", () => {
    async function redirectToNode(): Promise<void> {
        const actual = await vi.importActual<typeof import("@/utils/process")>("@/utils/process");
        vi.mocked(runProcess).mockImplementation((command, arguments_, options) => {
            expect(command).toBe("mp4decrypt");
            return actual.runProcess(process.execPath, arguments_, options);
        });
    }

    test("rejects Bento4 ERROR lines even on exit code 0 and after diagnostic truncation", async () => {
        await redirectToNode();

        await expect(runMp4Decrypt(["-e", "process.stderr.write('WARNING: benign\\n');"])).resolves.toBeUndefined();

        await expect(runMp4Decrypt(["-e", "process.stderr.write('WARNING: ok\\nERROR: bad key\\n');"])).rejects.toThrow(
            "ERROR: bad key",
        );

        await expect(
            runMp4Decrypt(["-e", "process.stderr.write('W'.repeat(1024 * 1024 + 128) + '\\nERROR: late failure\\n');"]),
        ).rejects.toThrow("[diagnostic output truncated]");
    });

    test("supports ALS AbortSignal cancellation", async () => {
        await redirectToNode();
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 80);

        await expect(
            runWithAbortSignal(controller.signal, () => runMp4Decrypt(["-e", "setInterval(() => {}, 1000);"])),
        ).rejects.toBeInstanceOf(ProcessAbortError);
    });
});
