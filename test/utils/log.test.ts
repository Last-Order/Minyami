import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { getAbortSignal, iterateWithAbortSignal, runWithAbortSignal } from "@/utils/abort";
import logger, { createConsoleLogger, getLogger, Logger, noopLogger, runWithLogger } from "@/utils/log";

describe("ConsoleLogger", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    test("colors terminal warnings and errors on stderr even when stdout is redirected", () => {
        const result = spawnSync(
            process.execPath,
            [
                "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
                "--input-type=module",
                "-e",
                `
                    import { registerHooks } from "node:module";
                    registerHooks({
                        resolve(specifier, context, next) {
                            try {
                                return next(specifier, context);
                            } catch {
                                return next(specifier + ".ts", context);
                            }
                        },
                    });
                    const { createConsoleLogger } = await import("./src/utils/log.ts");
                    const logger = createConsoleLogger();
                    Object.defineProperty(process.stderr, "isTTY", { value: true });
                    logger.info("status");
                    logger.warning("retry warning");
                    logger.error("fatal error", new Error("boom"));
                `,
            ],
            {
                cwd: resolve(import.meta.dirname, "../.."),
                encoding: "utf8",
                env: { ...process.env, FORCE_COLOR: undefined, NO_COLOR: undefined, NODE_DISABLE_COLORS: undefined },
            },
        );

        expect(result.status).toBe(0);
        expect(result.stdout).toBe("[MINYAMI][INFO] status\n");
        expect(result.stderr).toBe(
            "\u001b[33m[MINYAMI][WARN] retry warning\u001b[39m\n\u001b[31m[MINYAMI][ERROR] fatal error boom\u001b[39m\n",
        );
    });

    test("writes error causes to stderr without requiring debug mode and isolates debug per logger instance", () => {
        const errorOutput = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const debugOutput = vi.spyOn(console, "debug").mockImplementation(() => undefined);
        const regularLogger = createConsoleLogger();
        const debugLogger = createConsoleLogger({ debug: true });

        regularLogger.debug("hidden debug");
        regularLogger.error("Aborted due to critical error.", new Error("Invalid encryption key."));
        expect(debugOutput).not.toHaveBeenCalled();
        expect(errorOutput).toHaveBeenCalledWith(
            expect.stringContaining("Aborted due to critical error. Invalid encryption key."),
        );

        const cause = new Error("Detailed cause");
        debugLogger.debug("visible debug");
        debugLogger.error("Failure with stack.", cause);
        expect(debugOutput).toHaveBeenCalledWith(expect.stringContaining("visible debug"));
        expect(debugOutput).toHaveBeenCalledWith(cause);
    });

    test("noopLogger suppresses all console output", () => {
        const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
        const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

        noopLogger.debug("a");
        noopLogger.info("b");
        noopLogger.warning("c");
        noopLogger.error("d", new Error("e"));

        expect(debug).not.toHaveBeenCalled();
        expect(info).not.toHaveBeenCalled();
        expect(warn).not.toHaveBeenCalled();
        expect(error).not.toHaveBeenCalled();
    });

    test("preserves logger and abort signal orthogonally in the unified execution context", async () => {
        const messages: string[] = [];
        const scopedLogger: Logger = {
            debug: (message) => messages.push(`debug:${String(message)}`),
            info: (message) => messages.push(`info:${message}`),
            warning: (message) => messages.push(`warn:${message}`),
            error: (message) => messages.push(`error:${message}`),
        };
        const outerAbort = new AbortController();
        const innerAbort = new AbortController();

        await runWithLogger(scopedLogger, async () => {
            expect(getLogger()).toBe(scopedLogger);
            await runWithAbortSignal(outerAbort.signal, async () => {
                expect(getLogger()).toBe(scopedLogger);
                expect(getAbortSignal()).toBe(outerAbort.signal);
                logger.info("inside outer abort");

                const iterable = iterateWithAbortSignal(innerAbort.signal, async function* () {
                    expect(getLogger()).toBe(scopedLogger);
                    expect(getAbortSignal()).toBe(innerAbort.signal);
                    logger.warning("inside iterator");
                    yield 1;
                });

                for await (const value of iterable) {
                    expect(value).toBe(1);
                    expect(getAbortSignal()).toBe(outerAbort.signal);
                }
            });
        });

        expect(getLogger()).not.toBe(scopedLogger);
        expect(messages).toEqual(["info:inside outer abort", "warn:inside iterator"]);
    });
});
