/*
 * Async work with something to put back afterwards, written outside the components: React Compiler skips any
 * component or hook that holds a `finally` (or a `try` without a `catch`, or a `throw` inside a `try`).
 */

/** Runs `work`; a failure goes to `onError` (not thrown), and `finish` runs after either. */
export async function attempt<T>(
  work: () => Promise<T>,
  onError: (error: unknown) => void,
  finish?: () => void,
): Promise<T | undefined> {
  try {
    return await work();
  } catch (error) {
    onError(error);
    return undefined;
  } finally {
    finish?.();
  }
}

/** Runs `work` and lets a failure through; `finish` runs after either. */
export async function afterwards<T>(work: () => Promise<T>, finish: () => void): Promise<T> {
  try {
    return await work();
  } finally {
    finish();
  }
}

export function requireSuccessfulWrites(settled: readonly PromiseSettledResult<unknown>[]): void {
  const failure = settled.find((result) => result.status === "rejected");
  if (failure) throw failure.reason;
}

/**
 * Runs `work` with a busy flag up around it: the flag always comes down, and a failure goes to `onError` instead of
 * being thrown.
 */
export async function whileBusy(
  setBusy: (busy: boolean) => void,
  work: () => Promise<unknown>,
  onError: (error: unknown) => void,
): Promise<void> {
  setBusy(true);
  await attempt(work, onError, () => setBusy(false));
}
