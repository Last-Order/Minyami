import { StringDecoder } from "string_decoder";
import { runProcess } from "@/utils/process";

const MP4DECRYPT_COMMAND = "mp4decrypt";
const ERROR_LINE_PREFIX = "ERROR:";

/**
 * Scans stderr in O(1) memory so Bento4 `ERROR:` lines remain detectable even when
 * retained diagnostic output has been truncated at the shared buffer limit.
 */
class ErrorLineDetector {
    private readonly decoder = new StringDecoder("utf8");
    private linePrefix = "";
    private atLineStart = true;
    private detected = false;

    push(chunk: Buffer): void {
        if (this.detected) {
            return;
        }
        this.scan(this.decoder.write(chunk));
    }

    finish(): boolean {
        if (!this.detected) {
            this.scan(this.decoder.end());
        }
        return this.detected;
    }

    private scan(text: string): void {
        for (const char of text) {
            if (char === "\n" || char === "\r") {
                this.atLineStart = true;
                this.linePrefix = "";
                continue;
            }
            if (!this.atLineStart) {
                continue;
            }
            this.linePrefix += char;
            if (this.linePrefix === ERROR_LINE_PREFIX) {
                this.detected = true;
                return;
            }
            if (!ERROR_LINE_PREFIX.startsWith(this.linePrefix)) {
                this.atLineStart = false;
                this.linePrefix = "";
            }
        }
    }
}

/** Runs Bento4 directly so paths and decryption keys are never interpreted by a shell. */
export async function runMp4Decrypt(arguments_: readonly string[]): Promise<void> {
    const errorDetector = new ErrorLineDetector();
    const result = await runProcess(MP4DECRYPT_COMMAND, arguments_, {
        captureStderr: true,
        onStderrChunk: (chunk) => errorDetector.push(chunk),
    });
    const detail = result.stderr;
    if (result.exitCode !== 0) {
        throw new Error(
            `${MP4DECRYPT_COMMAND} exited with code ${result.exitCode === null ? "unknown" : result.exitCode}${
                detail ? `: ${detail}` : "."
            }`,
        );
    }
    // Bento4 1.6 may print a processing error and still return zero.
    if (errorDetector.finish()) {
        throw new Error(`${MP4DECRYPT_COMMAND} failed${detail ? `: ${detail}` : "."}`);
    }
}
