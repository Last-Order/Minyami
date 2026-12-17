export interface CliOptions {
    [key: string]: unknown;
    verbose?: boolean;
    noProxy?: boolean;
    threads?: number;
    retries?: number;
    output?: string;
    tempDir?: string;
    cookies?: string;
    headers?: string | string[];
    proxy?: string;
    noMerge?: boolean;
    keep?: boolean;
    keepEncryptedChunks?: boolean;
    key?: string | string[];
    live?: boolean;
    slice?: string;
}

const COMMAND_NAMES = new Set(["help", "h", "version", "download", "d"]);
const EXPLICIT_COMMAND_FLAGS = new Set([...COMMAND_NAMES].flatMap((name) => [`-${name}`, `--${name}`]));

export function normalizeCliArguments(args: readonly string[]): string[] {
    const firstArg = args[0];
    // Erii reads process.argv during construction; route bare input shorthand through its existing download command.
    if (
        !firstArg ||
        firstArg.startsWith("-") ||
        COMMAND_NAMES.has(firstArg) ||
        args.some((arg) => EXPLICIT_COMMAND_FLAGS.has(arg))
    ) {
        return [...args];
    }
    return ["--download", ...args];
}
