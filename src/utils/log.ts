import { styleText } from "node:util";
import { getExecutionContext, runWithExecutionContext } from "./context";

export interface Logger {
    debug(message: unknown): void;
    info(message: string): void;
    warning(message: string): void;
    error(message: string, error?: unknown): void;
}

export interface ConsoleLoggerOptions {
    readonly debug?: boolean;
}

function getErrorMessage(error: unknown): string {
    if (error instanceof Error) {
        return error.message;
    }
    if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
        return error.message;
    }
    return error === undefined ? "" : String(error);
}

class ConsoleLogger implements Logger {
    private readonly isDebugMode: boolean;

    constructor(options: ConsoleLoggerOptions = {}) {
        this.isDebugMode = Boolean(options.debug);
    }

    debug(message: unknown): void {
        if (this.isDebugMode) {
            console.debug(styleText("gray", `[MINYAMI][DEBUG] ${String(message)}`));
        }
    }

    info(message: string): void {
        console.info(styleText("white", `[MINYAMI][INFO] ${message}`));
    }

    warning(message: string): void {
        console.warn(styleText("yellow", `[MINYAMI][WARN] ${message}`, { stream: process.stderr }));
    }

    error(message: string, error?: unknown): void {
        if (error !== undefined && this.isDebugMode) {
            console.debug(error);
        }
        // Fatal errors must retain a concise cause outside debug mode; only the stack trace is debug-only.
        const detail = getErrorMessage(error);
        const reason = detail ? ` ${detail}` : "";
        console.error(styleText("red", `[MINYAMI][ERROR] ${message}${reason}`, { stream: process.stderr }));
    }
}

export function createConsoleLogger(options: ConsoleLoggerOptions = {}): Logger {
    return new ConsoleLogger(options);
}

export const noopLogger: Logger = Object.freeze({
    debug() {},
    info() {},
    warning() {},
    error() {},
});

const defaultLogger = createConsoleLogger();

export function getLogger(): Logger {
    return getExecutionContext()?.logger ?? defaultLogger;
}

/** Runs one sync or async branch with an isolated logger bound in the execution context. */
export function runWithLogger<T>(logger: Logger, operation: () => T): T {
    return runWithExecutionContext({ logger }, operation);
}

/** Stateless ambient logger proxy backed by the current execution context. */
const logger: Logger = {
    debug(message: unknown): void {
        getLogger().debug(message);
    },
    info(message: string): void {
        getLogger().info(message);
    },
    warning(message: string): void {
        getLogger().warning(message);
    },
    error(message: string, error?: unknown): void {
        getLogger().error(message, error);
    },
};

export default logger;
