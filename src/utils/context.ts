import { AsyncLocalStorage } from "node:async_hooks";
import type { Logger } from "./log";

export interface ExecutionContext {
    readonly logger?: Logger;
    readonly abortSignal?: AbortSignal;
}

const executionContextStorage = new AsyncLocalStorage<ExecutionContext>();

export function getExecutionContext(): ExecutionContext | undefined {
    return executionContextStorage.getStore();
}

/** Runs one sync or async branch with a shallowly merged execution context. */
export function runWithExecutionContext<T>(patch: ExecutionContext, operation: () => T): T {
    const current = executionContextStorage.getStore();
    return executionContextStorage.run(current ? { ...current, ...patch } : patch, operation);
}

/** Captures the current execution context so event/timer callbacks run inside it later. */
export function bindExecutionContext<TArgs extends readonly unknown[], TResult>(
    callback: (...args: TArgs) => TResult,
): (...args: TArgs) => TResult {
    const snapshot = AsyncLocalStorage.snapshot();
    return (...args: TArgs) => snapshot(callback, ...args);
}

/**
 * Captures the merged context when the iterable is created and re-enters it on
 * every iterator step, because creating an async generator does not run its body.
 */
export function iterateWithExecutionContext<T>(
    patch: ExecutionContext,
    createIterable: () => AsyncIterable<T>,
): AsyncIterable<T> {
    const current = executionContextStorage.getStore();
    const merged = current ? { ...current, ...patch } : { ...patch };
    return (async function* () {
        const iterator = executionContextStorage.run(merged, () => createIterable()[Symbol.asyncIterator]());
        try {
            while (true) {
                const result = await executionContextStorage.run(merged, () => iterator.next());
                if (result.done) {
                    return;
                }
                yield result.value;
            }
        } finally {
            await executionContextStorage.run(merged, () => iterator.return?.());
        }
    })();
}
